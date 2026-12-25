import { expect, test, type Page } from "@playwright/test";
import type { DesignerSchematicProjection } from "../../src/sdks/designer";
import { board, clickAt, mapCanvas, openBoard, projection, type Scene } from "./support/two-part-board";

/* What someone who knows KiCad tries first, in the schematic and on the board. */

const U1 = { x: -12, y: 0 };
const view = (page: Page, name: string) => page.getByRole("tab", { name, exact: true });
const schematic = (page: Page, scene: Scene) => projection<DesignerSchematicProjection>(page, scene.id, "schematic");
const part = async (page: Page, scene: Scene, reference: string) =>
  (await schematic(page, scene)).parts.find((item) => item.reference === reference);
const placement = async (page: Page, scene: Scene, reference: string) =>
  (await board(page, scene.id)).placements.find((item) => item.reference === reference)!;

async function openSchematic(page: Page) {
  await view(page, "Schem").click();
  const canvas = page.locator('[aria-label="Schematic canvas"]');
  await expect(canvas).toBeVisible();
  return { canvas, ...(await mapCanvas(page, canvas)) };
}

test("the part selected in one editor is selected in the other", async ({ page }) => {
  const scene = await openBoard(page);
  await clickAt(page, scene, U1);
  await expect(page.getByText(/^U1 — drag to move/)).toBeVisible();

  const sheet = await openSchematic(page);
  await expect(page.getByText(/^U1 — drag to move/)).toBeVisible();
  await clickAt(page, sheet, { x: 20, y: 0 });
  await expect(page.getByText(/^U2 — drag to move/)).toBeVisible();

  await view(page, "PCB").click();
  await expect(page.getByText(/^U2 — drag to move/)).toBeVisible();
  await scene.canvas.focus();
  await page.keyboard.press("Escape");
  await expect(page.getByText(/^U2 — drag to move/)).toBeHidden();
  await view(page, "Schem").click();
  await expect(page.getByText(/click to select/)).toBeVisible();
});

test("a selection taken over from the schematic leaves the side panel as the user left it", async ({ page }) => {
  const scene = await openBoard(page);
  const panel = page.getByRole("button", { name: "Toggle side panel" });
  const properties = page.getByRole("tab", { name: "Properties", exact: true });
  const sheet = await openSchematic(page);
  await clickAt(page, sheet, { x: 0, y: 0 });
  await expect(page.getByText(/^U1 — drag to move/)).toBeVisible();
  await expect(properties).toBeVisible();
  await panel.click();
  await expect(properties).toBeHidden();
  await view(page, "PCB").click();
  await expect(page.getByText(/^U1 — drag to move/)).toBeVisible();
  await expect(properties).toBeHidden();
  // A click on the board still opens it.
  await scene.canvas.focus();
  await page.keyboard.press("Escape");
  await expect(page.getByText(/^U1 — drag to move/)).toBeHidden();
  await clickAt(page, await mapCanvas(page, scene.canvas), U1);
  await expect(properties).toBeVisible();
});

test("in the schematic a part is turned while it is placed, mirrored and duplicated", async ({ page }) => {
  const scene = await openBoard(page);
  const sheet = await openSchematic(page);

  await page.getByRole("button", { name: "Place component" }).click();
  await page.getByPlaceholder(/^Search component/).fill(scene.component);
  await expect(page.getByRole("dialog").getByText(scene.component).first()).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Click to place · R rotate · X mirror · Esc cancel")).toBeVisible();
  const free = sheet.at({ x: 10, y: -10 });
  await page.mouse.move(free.x, free.y, { steps: 3 });
  await page.keyboard.press("r");
  await page.mouse.click(free.x, free.y);
  await expect.poll(async () => (await part(page, scene, "U3"))?.rotationDeg).toBe(90);
  await page.keyboard.press("Escape");

  await clickAt(page, sheet, { x: 0, y: 0 });
  await expect(page.getByText(/^U1 — drag to move/)).toBeVisible();
  await page.keyboard.press("x");
  await expect.poll(async () => (await part(page, scene, "U1"))?.mirrored).toBe(true);
  await page.keyboard.press("ControlOrMeta+d");
  await expect.poll(async () => (await schematic(page, scene)).parts.length).toBe(4);
  // The copy is what the user goes on with.
  await expect(page.getByText(/^U4 — drag to move/)).toBeVisible();
  expect(await part(page, scene, "U4")).toMatchObject({ mirrored: true });
});

test("W starts a wire, and a wire names its net", async ({ page }) => {
  const scene = await openBoard(page);
  const sheet = await openSchematic(page);
  await expect(page.getByRole("button", { name: "ERC not run", exact: true })).toBeVisible();
  await expect(page.getByText(/Click a pin to start a wire \(W\)/)).toBeVisible();
  await sheet.canvas.focus();
  await page.keyboard.press("w");
  await expect(page.getByText("Click a pin to start the wire · Esc cancel")).toBeVisible();
  await page.keyboard.press("Escape");

  await clickAt(page, sheet, { x: 12, y: 0 });
  const name = page.getByRole("textbox", { name: "Net name", exact: true });
  await expect(name).toHaveValue("GND");
  await name.fill("VBUS");
  await name.press("Enter");
  await expect.poll(async () => (await schematic(page, scene)).labels.map((label) => label.text)).toEqual(["VBUS"]);
  await expect.poll(async () => Object.values((await board(page, scene.id)).netNames ?? {})).toContain("VBUS");
});

test("on the board every press of undo counts, and a drag with a turn is one step", async ({ page }) => {
  const scene = await openBoard(page);
  await clickAt(page, scene, U1);
  await expect(page.getByText(/^U1 — drag to move/)).toBeVisible();
  for (const rotationDeg of [90, 180, 270]) {
    await page.keyboard.press("r");
    await expect.poll(async () => (await placement(page, scene, "U1")).rotationDeg).toBe(rotationDeg);
  }
  for (let press = 0; press < 3; press += 1) await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await placement(page, scene, "U1")).rotationDeg).toBe(0);

  const [from, to] = [scene.at(U1), scene.at({ x: -12, y: 8 })];
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, (from.y + to.y) / 2, { steps: 4 });
  await page.keyboard.press("r");
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await placement(page, scene, "U1")).rotationDeg).toBe(90);
  expect((await placement(page, scene, "U1")).positionMm.y).toBeCloseTo(8, 0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await placement(page, scene, "U1")).rotationDeg).toBe(0);
  expect((await placement(page, scene, "U1")).positionMm.y).toBe(0);
});

test("X starts a track, and the list of items under the pointer closes with the next click", async ({ page }) => {
  const scene = await openBoard(page);
  await scene.canvas.focus();
  await page.keyboard.press("x");
  await expect(page.getByText("Route — click a pad to start")).toBeVisible();
  await page.keyboard.press("Escape");

  const list = page.getByRole("listbox", { name: "Items under the pointer" });
  await page.keyboard.down("Alt");
  await clickAt(page, scene, { x: -9, y: 0 });
  await page.keyboard.up("Alt");
  await expect(list).toContainText("Pad 2 · U1");
  await clickAt(page, scene, { x: 0, y: -12 });
  await expect(list).toBeHidden();
});

test("the name of a part is printed, put on a side and hidden again", async ({ page }) => {
  const scene = await openBoard(page);
  await clickAt(page, scene, U1);
  const printed = page.getByRole("checkbox", { name: "Print the name on the board" });
  const text = async () => (await placement(page, scene, "U1")).referenceText;
  // This footprint prints no name of its own.
  await expect(printed).not.toBeChecked();
  await printed.click({ force: true });
  await expect.poll(async () => (await text())?.atMm.y).toBeGreaterThan(1);
  await page.getByRole("button", { name: "Name below the part" }).click();
  await expect.poll(async () => (await text())?.atMm.y).toBeLessThan(-1);
  await printed.click({ force: true });
  await expect.poll(async () => (await text())?.hidden).toBe(true);

  await scene.canvas.focus();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Tidy names" }).click();
  await expect(page.getByRole("status").filter({ hasText: "All names are easy to read." })).toBeVisible();
});

test("net names appear on pads and tracks when the view is close enough", async ({ page }) => {
  const scene = await openBoard(page);
  /** Nearly white pixels in a box around a page point: the letters. */
  const letters = async (point: { x: number; y: number }, width: number, height: number) => {
    const png = await page.screenshot({ clip: { x: point.x - width / 2, y: point.y - height / 2, width, height } });
    return page.evaluate(async (b64) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
      let count = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i]! > 200 && data[i + 1]! > 200 && data[i + 2]! > 200) count += 1;
      return count;
    }, png.toString("base64"));
  };
  // The middle of the GND track, and just below the number of a GND pad.
  for (const target of [{ x: 0, y: -8 }, { x: 9, y: -0.32 }]) {
    await page.getByRole("button", { name: "Fit board", exact: true }).click();
    const point = scene.at(target);
    await page.mouse.move(point.x, point.y + 60);
    await expect.poll(() => letters(point, 60, 10)).toBeLessThan(5);
    // Zooming keeps the point under the pointer where it is.
    await page.mouse.move(point.x, point.y);
    for (let step = 0; step < 6; step += 1) await page.mouse.wheel(0, -240);
    await page.mouse.move(point.x, point.y + 200);
    await expect.poll(() => letters(point, 60, 24)).toBeGreaterThan(80);
  }
});
