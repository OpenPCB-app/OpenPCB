import { expect, test, type Locator, type Page } from "@playwright/test";
import type {
  DesignerCommand,
  DesignerDispatchResult,
  DesignerPcbProjection,
  DesignerPlacedPart,
  DesignerSchematicProjection,
} from "../../src/sdks/designer";
import { canvasPaint } from "./support/offline-canvas";

/*
 * What a user sees and touches on the PCB canvas. One board: two parts with
 * 2 mm pads whose inner pads share GND, one GND trace on the other side and
 * one mounting hole.
 */

const DESIGNER = "/api/modules/designer";
const NM = 1_000_000;
const PAD = { left: { x: -9, y: 0 }, right: { x: 9, y: 0 } };

async function importPart(page: Page): Promise<string> {
  const name = `UX probe ${crypto.randomUUID()}`;
  const response = await page.request.post("/api/modules/library/imports/drawn", {
    data: {
      drawnSymbol: {
        referencePrefix: "U",
        source: {
          name,
          unitCount: 1,
          referenceText: "U?",
          valueText: "UX probe",
          pins: [-2, 2].map((x, index) => ({
            id: `pin-${index + 1}`,
            number: `${index + 1}`,
            name: `P${index + 1}`,
            electricalType: "passive",
            unit: 1,
            hidden: false,
            positionMm: { x, y: 0 },
            lengthMm: 1,
            rotationDeg: index === 0 ? 0 : 180,
          })),
          graphics: [],
          warnings: [],
        },
      },
      footprintMode: "drawn",
      drawnFootprint: {
        source: {
          name,
          pads: [-3, 3].map((x, index) => ({
            id: `pad-${index + 1}`,
            number: `${index + 1}`,
            shape: "rect",
            centerMm: { x, y: 0 },
            widthMm: 2,
            heightMm: 2,
            rotationDeg: 0,
            layer: "F.Cu",
          })),
          graphics: [],
          labels: [],
          warnings: [],
        },
        metadata: { name, mountType: "smd", packageCode: { imperial: null, metric: null }, tags: [] },
      },
      component: { name, description: "PCB canvas UX fixture" },
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { data: { componentId: string } }).data.componentId;
}

async function projection<T>(page: Page, id: string, view: "schematic" | "pcb"): Promise<T> {
  const response = await page.request.get(`${DESIGNER}/designs/${id}/projection/${view}`);
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { data: { projection: T } }).data.projection;
}
const board = (page: Page, id: string) => projection<DesignerPcbProjection>(page, id, "pcb");

async function send(page: Page, id: string, command: DesignerCommand): Promise<string | null> {
  const { revision } = await projection<DesignerSchematicProjection>(page, id, "schematic");
  const response = await page.request.post(`${DESIGNER}/designs/${id}/commands`, {
    data: {
      commandId: crypto.randomUUID(),
      sessionId: "e2e-ux-seed",
      aggregateId: id,
      baseRevision: revision,
      issuedAt: Date.now(),
      command,
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const { result } = ((await response.json()) as { data: { result: DesignerDispatchResult } }).data;
  if (!result.ok) throw new Error(`Seed command refused: ${JSON.stringify({ command, result })}`);
  return result.createdEntityId;
}

interface Scene {
  id: string;
  canvas: Locator;
  /** Board millimetres to page pixels, read back from the status bar. */
  at(point: { x: number; y: number }): { x: number; y: number };
}

async function cursorMm(page: Page): Promise<{ x: number; y: number }> {
  const text = await page.locator("body").innerText();
  const match = /\bX\s+(-?[\d.]+)\s+Y\s+(-?[\d.]+)/.exec(text);
  if (!match) throw new Error("no cursor readout");
  return { x: Number(match[1]), y: Number(match[2]) };
}

async function openBoard(page: Page): Promise<Scene> {
  const componentId = await importPart(page);
  const name = `UX board ${crypto.randomUUID()}`;
  const created = await page.request.post(`${DESIGNER}/designs`, { data: { name } });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = ((await created.json()) as { data: { design: { id: string } } }).data.design;

  const parts: DesignerPlacedPart[] = [];
  for (const x of [0, 20]) {
    const partId = await send(page, id, { type: "place_part", componentId, positionNm: { x: x * NM, y: 0 } });
    const { parts: placed } = await projection<DesignerSchematicProjection>(page, id, "schematic");
    parts.push(placed.find((part) => part.id === partId)!);
  }
  const pin = (index: number, number: string) => parts[index]!.pins.find((entry) => entry.number === number)!;
  await send(page, id, { type: "create_wire", sourcePinId: pin(0, "2").id, targetPinId: pin(1, "1").id });
  await send(page, id, { type: "upsert_label", text: "GND", positionNm: pin(0, "2").worldPositionNm });
  const placements = (await board(page, id)).placements;
  for (const [index, x] of [-12, 12].entries()) {
    const placement = placements.find((entry) => entry.partId === parts[index]!.id)!;
    await send(page, id, { type: "pcb_move_placement", placementId: placement.id, positionMm: { x, y: 0 } });
  }
  const { netNames } = await board(page, id);
  const gnd = Object.entries(netNames ?? {}).find(([, net]) => net === "GND")![0];
  await send(page, id, {
    type: "pcb_add_trace",
    layer: "B.Cu",
    netId: gnd,
    netClassId: "gnd",
    widthMm: 0.6,
    segmentMode: "manhattan-45",
    pointsNm: [{ x: -5 * NM, y: -8 * NM }, { x: 5 * NM, y: -8 * NM }],
  });
  await send(page, id, { type: "pcb_add_free_hole", centerMm: { x: 0, y: 10 }, drillMm: 3.2 });

  await page.goto("/");
  await page.getByText(name, { exact: true }).first().dblclick();
  await page.getByRole("tab", { name: "PCB", exact: true }).click();
  const canvas = page.locator('[aria-label="PCB canvas"]');
  await expect(canvas).toBeVisible();
  await page.getByRole("button", { name: "Fit board", exact: true }).click();

  const box = (await canvas.boundingBox())!;
  const probe = async (dx: number, dy: number) => {
    const point = { x: box.x + box.width / 2 + dx, y: box.y + box.height / 2 + dy };
    await page.mouse.move(point.x, point.y);
    return { point, mm: await cursorMm(page) };
  };
  let scale = 0;
  let origin = { x: 0, y: 0 };
  await expect(async () => {
    const a = await probe(-100, -60);
    await page.waitForTimeout(100);
    const before = await cursorMm(page);
    const b = await probe(100, 60);
    await page.waitForTimeout(100);
    const after = await cursorMm(page);
    scale = (b.point.x - a.point.x) / (after.x - before.x);
    expect(Math.abs(scale - (a.point.y - b.point.y) / (after.y - before.y))).toBeLessThan(0.1);
    origin = { x: a.point.x - before.x * scale, y: a.point.y + before.y * scale };
    // Fitted: the board's centre is the canvas' centre.
    expect(Math.abs(origin.x - (box.x + box.width / 2))).toBeLessThan(3);
  }).toPass({ timeout: 20_000 });
  return {
    id,
    canvas,
    at: ({ x, y }) => ({ x: origin.x + x * scale, y: origin.y - y * scale }),
  };
}

async function clickAt(page: Page, scene: Scene, point: { x: number; y: number }): Promise<void> {
  const { x, y } = scene.at(point);
  await page.mouse.move(x, y, { steps: 3 });
  await page.mouse.click(x, y);
}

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
