import { expect, test, type Page } from "@playwright/test";
import { canvasPaint } from "./support/offline-canvas";
import { PAD, board, clickAt, openBoard } from "./support/two-part-board";

/* What a user sees and touches on the PCB canvas. */

async function pixel(page: Page, point: { x: number; y: number }): Promise<number[]> {
  const png = await page.screenshot({
    clip: { x: Math.round(point.x), y: Math.round(point.y), width: 1, height: 1 },
  });
  return page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const surface = document.createElement("canvas");
    const context = surface.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }, png.toString("base64"));
}

/** WCAG 2.1 contrast ratio. */
function contrast(a: number[], b: number[]): number {
  const luminance = (rgb: number[]) => {
    const [r, g, bl] = rgb.map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const inspector = (page: Page) => page.getByRole("spinbutton", { name: "Width", exact: true });

test("a route takes its net's class width, its pads stay readable, and the canvas keeps its place", async ({ page }) => {
  const scene = await openBoard(page);
  const top = async () => (await scene.canvas.boundingBox())!;
  const before = await top();
  const row = page.getByTestId("pcb-tool-row");
  await expect(row).toHaveCount(1);

  await scene.canvas.focus();
  await page.keyboard.press("r");
  await expect(page.getByText("Route — click a pad to start")).toBeVisible();
  expect(await top()).toEqual(before);

  await clickAt(page, scene, PAD.left);
  const head = scene.at({ x: 0, y: 4 });
  await page.mouse.move(head.x, head.y, { steps: 4 });
  const status = page.getByRole("region", { name: "Route status" });
  await expect(status).toContainText("GND");
  await expect(status).toContainText("0.40 mm");
  await expect(status).toContainText("netclass 'GND'");
  expect(await top()).toEqual(before);

  const ground = await pixel(page, scene.at({ x: 0, y: -4 }));
  for (const pad of [{ x: 9.6, y: 0.6 }, { x: 15.6, y: 0.6 }, { x: -15.6, y: 0.6 }])
    expect(contrast(await pixel(page, scene.at(pad)), ground), JSON.stringify(pad)).toBeGreaterThan(3);

  await clickAt(page, scene, PAD.right);
  await expect.poll(async () => (await board(page, scene.id)).traces.length).toBe(2);
  const routed = (await board(page, scene.id)).traces.find((trace) => trace.layer === "F.Cu")!;
  expect(routed.widthMm).toBe(0.4);
  expect((await board(page, scene.id)).ratsnest).toEqual([]);
  expect(await top()).toEqual(before);

  await page.keyboard.press("Escape");
  await page.keyboard.press("z");
  await expect(row).toContainText("Zone");
  // Wide enough to read which net the copper will carry.
  expect((await page.getByLabel("Zone net", { exact: true }).boundingBox())!.width).toBeGreaterThan(80);
  expect(await top()).toEqual(before);
});

test("a route on the other layer keeps the pads in sight and does not end on them", async ({ page }) => {
  const scene = await openBoard(page);
  const row = page.getByTestId("pcb-tool-row");
  await scene.canvas.focus();
  await page.keyboard.press("b");
  await page.keyboard.press("r");
  await expect(row).toContainText("Bottom Copper");
  await clickAt(page, scene, { x: -9, y: -4 });
  const head = scene.at({ x: -11, y: -3 });
  await page.mouse.move(head.x, head.y, { steps: 3 });
  const status = page.getByRole("region", { name: "Route status" });
  await expect(status).toContainText("no net");

  const ground = await pixel(page, scene.at({ x: 0, y: -4 }));
  for (const pad of [{ x: 9.6, y: 0.6 }, { x: 15.6, y: 0.6 }, { x: -15.6, y: 0.6 }])
    expect(contrast(await pixel(page, scene.at(pad)), ground), JSON.stringify(pad)).toBeGreaterThan(1.5);

  // The pad is top copper only: bottom copper drawn over it does not touch it.
  await clickAt(page, scene, PAD.left);
  await page.mouse.move(head.x, head.y, { steps: 3 });
  await expect(status).toContainText("no net");
  expect((await board(page, scene.id)).traces).toHaveLength(1);
});

test("a trace on the other layer can be picked, edited, deleted with its neighbours and restored", async ({ page }) => {
  const scene = await openBoard(page);
  await clickAt(page, scene, { x: 2, y: -8 });
  const width = inspector(page);
  await expect(width).toHaveValue("0.6");
  await width.fill("0.8");
  await width.press("Enter");
  await expect.poll(async () => (await board(page, scene.id)).traces[0]!.widthMm).toBe(0.8);

  const { x, y } = scene.at({ x: 0, y: -8 });
  await page.mouse.click(x, y, { button: "right" });
  await expect(page.getByRole("menuitem", { name: /Delete trace/ })).toBeVisible();
  await page.keyboard.press("Escape");

  const hole = scene.at({ x: 0, y: 10 });
  await page.keyboard.down("Shift");
  await page.mouse.click(hole.x, hole.y);
  await page.keyboard.up("Shift");
  await expect(width).toBeHidden();
  await page.keyboard.press("Delete");
  const left = async () => {
    const now = await board(page, scene.id);
    return [now.traces.length, now.freeHoles?.length ?? 0];
  };
  await expect.poll(left).toEqual([0, 0]);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(left).toEqual([1, 1]);
});

test("a refused edit says why and pauses nothing", async ({ page }) => {
  const scene = await openBoard(page);
  await clickAt(page, scene, { x: 2, y: -8 });
  const width = inspector(page);
  // Wider than the board can hold next to its edge.
  await width.fill("20");
  await width.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "not changed" })).toBeVisible();
  await expect(page.getByText("retained in this session")).toHaveCount(0);
  await expect(width).toHaveValue("0.6");
  await width.fill("0.7");
  await width.press("Enter");
  await expect.poll(async () => (await board(page, scene.id)).traces[0]!.widthMm).toBe(0.7);
});

test("the grid, the zoom readout and every Add tool answer", async ({ page }) => {
  const scene = await openBoard(page);
  const canvas = page.locator('[data-testid="designer-pcb-canvas"]');
  const grid = page.getByRole("button", { name: "Show grid", exact: true });
  const shown = await canvasPaint(page, canvas);
  await grid.click();
  await expect.poll(async () => (await canvasPaint(page, canvas)).painted).toBeLessThan(shown.painted - 500);
  await grid.click();

  const zoom = async () => Number(/zoom\s+(\d+)%/.exec(await page.locator("body").innerText())?.[1]);
  const fitted = await zoom();
  const centre = scene.at({ x: 0, y: 0 });
  await page.mouse.move(centre.x, centre.y);
  await page.mouse.wheel(0, -400);
  await expect.poll(zoom).toBeGreaterThan(fitted);
  await page.getByRole("button", { name: "Fit board", exact: true }).click();
  await expect.poll(zoom).toBe(fitted);

  const row = page.getByTestId("pcb-tool-row");
  for (const [item, tool] of [["Hole", "Hole"], ["Pad", "Pad"], ["Text", "Text"], ["Zone", "Zone"], ["Keepout", "Keepout"]]) {
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^${item}`) }).click();
    await expect(row).toContainText(tool!);
    await page.keyboard.press("Escape");
    await expect(row).toContainText("Select");
  }

  const add = page.getByRole("button", { name: "Add", exact: true });
  const keepout = page.getByRole("button", { name: /^Keepout/ });
  for (const close of [() => page.keyboard.press("Escape"), () => page.mouse.click(centre.x, centre.y)]) {
    await add.click();
    await expect(keepout).toBeVisible();
    await close();
    await expect(keepout).toBeHidden();
  }
});

test("the DRC list starts with the findings and keeps the bookkeeping folded", async ({ page }) => {
  await openBoard(page);
  await page.getByRole("tab", { name: "DRC", exact: true }).last().click();
  const run = page.waitForResponse((res) => /\/drc\/runs$/.test(res.url()));
  await page.getByRole("button", { name: "Run DRC", exact: true }).click();
  await run;
  const first = page.getByText("Unconnected net", { exact: false }).first();
  await expect(first).toBeVisible();
  const identity = page.getByRole("region", { name: "Net identity", exact: true });
  await expect(identity).toContainText("Net references: all in order");
  await expect(identity.getByText("Refresh identity status")).toBeHidden();
  await expect(page.getByText("does not certify board manufacturability")).toBeVisible();
  await expect(page.getByText(/stages ran/)).toBeHidden();
  const [finding, note] = [(await first.boundingBox())!, (await identity.boundingBox())!];
  expect(finding.y).toBeLessThan(note.y);
});
