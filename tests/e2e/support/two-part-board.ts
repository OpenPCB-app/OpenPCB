import { expect, type Locator, type Page } from "@playwright/test";
import type {
  DesignerCommand,
  DesignerDispatchResult,
  DesignerPcbProjection,
  DesignerPlacedPart,
  DesignerSchematicProjection,
} from "../../../src/sdks/designer";

/*
 * One design: two parts with 2 mm pads whose inner pads share GND, one GND
 * trace on the other side and one mounting hole.
 */

const DESIGNER = "/api/modules/designer";
const NM = 1_000_000;
export const PAD = { left: { x: -9, y: 0 }, right: { x: 9, y: 0 } };

async function importPart(page: Page): Promise<{ componentId: string; component: string }> {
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
  const { componentId } = ((await response.json()) as { data: { componentId: string } }).data;
  return { componentId, component: name };
}

export async function projection<T>(page: Page, id: string, view: "schematic" | "pcb"): Promise<T> {
  const response = await page.request.get(`${DESIGNER}/designs/${id}/projection/${view}`);
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { data: { projection: T } }).data.projection;
}
export const board = (page: Page, id: string) => projection<DesignerPcbProjection>(page, id, "pcb");

export async function send(page: Page, id: string, command: DesignerCommand): Promise<string | null> {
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

export interface Scene {
  id: string;
  /** Name of the library component of both parts. */
  component: string;
  canvas: Locator;
  /** Board millimetres to page pixels, read back from the status bar. */
  at(point: { x: number; y: number }): { x: number; y: number };
}

const cursorText = async (page: Page) =>
  /\bX\s+(-?[\d.]+)\s+Y\s+(-?[\d.]+)/.exec(await page.locator("body").innerText())?.[0] ?? "";

async function cursorMm(page: Page): Promise<{ x: number; y: number }> {
  const match = /(-?[\d.]+)\s+Y\s+(-?[\d.]+)/.exec(await cursorText(page));
  if (!match) throw new Error("no cursor readout");
  return { x: Number(match[1]), y: Number(match[2]) };
}

/** Millimetres to page pixels, read back from the cursor position in the status bar. */
export async function mapCanvas(page: Page, canvas: Locator): Promise<Pick<Scene, "at"> & { centre: { x: number; y: number } }> {
  const box = (await canvas.boundingBox())!;
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const probe = async (dx: number, dy: number) => {
    const point = { x: centre.x + dx, y: centre.y + dy };
    const before = await cursorText(page);
    await page.mouse.move(point.x, point.y);
    // The readout follows the pointer a frame later, on a busy machine much later.
    await expect.poll(() => cursorText(page), { timeout: 2_000 }).not.toBe(before).catch(() => undefined);
    return { point, mm: await cursorMm(page) };
  };
  let scale = 0;
  let origin = { x: 0, y: 0 };
  await expect(async () => {
    const a = await probe(-100, -60);
    const b = await probe(100, 60);
    scale = (b.point.x - a.point.x) / (b.mm.x - a.mm.x);
    expect(scale).toBeGreaterThan(0);
    expect(Math.abs(scale - (a.point.y - b.point.y) / (b.mm.y - a.mm.y))).toBeLessThan(0.1);
    origin = { x: a.point.x - a.mm.x * scale, y: a.point.y + a.mm.y * scale };
    // Measured twice, so that a view that was still moving is not taken.
    const again = await probe(-100, -60);
    expect(Math.hypot(again.mm.x - a.mm.x, again.mm.y - a.mm.y)).toBeLessThan(0.05);
  }).toPass({ timeout: 20_000 });
  return { centre, at: ({ x, y }) => ({ x: origin.x + x * scale, y: origin.y - y * scale }) };
}

export async function openBoard(page: Page): Promise<Scene> {
  const { componentId, component } = await importPart(page);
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

  const { at, centre } = await mapCanvas(page, canvas);
  // Fitted: the board's centre is the canvas' centre.
  expect(Math.hypot(at({ x: 0, y: 0 }).x - centre.x, at({ x: 0, y: 0 }).y - centre.y)).toBeLessThan(5);
  return { id, component, canvas, at };
}

export async function clickAt(page: Page, scene: Pick<Scene, "at">, point: { x: number; y: number }): Promise<void> {
  const { x, y } = scene.at(point);
  await page.mouse.move(x, y, { steps: 3 });
  await page.mouse.click(x, y);
}
