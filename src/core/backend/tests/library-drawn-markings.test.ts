import { describe, expect, test } from "bun:test";
import { boxSymbol } from "../../../modules/library/backend/import/box-symbol";
import { drawnMarkings } from "../../../modules/library/backend/import/drawn-markings";
import { placementCourtyardRegionsMm } from "../../../shared/pcb-geometry/courtyard-rings";
import { FOOTPRINT_AT_ORIGIN } from "../../../shared/pcb-geometry/footprint-pads";
import { drawnSymbolModel } from "../../../shared/rendering/drawn-symbol-model";
import { buildFootprintRenderModel } from "../../../shared/rendering/footprint-preview-builder";
import type { FootprintRenderSourcePad } from "../../../shared/rendering/types";

const pad = (number: string, x: number, y: number, widthMm: number, heightMm: number): FootprintRenderSourcePad =>
  ({ id: number, number, shape: "rect", centerMm: { x, y }, widthMm, heightMm, rotationDeg: 0, layer: "F.Cu" });
const markings = (input: Parameters<typeof drawnMarkings>[0]) => {
  const { graphics, labels } = drawnMarkings(input);
  const on = (layer: string) => graphics.filter((graphic) => graphic.layer === layer);
  return { silkscreen: on("F.SilkS").flatMap((graphic) => (graphic.kind === "polyline" ? [graphic.points.map(({ x, y }) => [x, y])] : [])),
    dot: on("F.SilkS").flatMap((graphic) => (graphic.kind === "circle" ? [graphic.center] : []))[0], courtyard: on("F.CrtYd")[0], body: on("F.Fab")[0], labels };
};
const CHIP = [pad("1", -0.51, 0, 0.54, 0.64), pad("2", 0.51, 0, 0.54, 0.64)];

describe("what is drawn around the pads of a new footprint", () => {
  test("the outline of a SOT-23-5 moves past its pads and stays within the courtyard", () => {
    const pads = [0.95, 0, -0.95].map((y, index) => pad(String(index + 1), -1.1375, y, 1.325, 0.6)).concat([-0.95, 0.95].map((y, index) => pad(String(index + 4), 1.1375, y, 1.325, 0.6)));
    const drawn = markings({ pads, bodyMm: { width: 1.6, height: 2.9 } });
    // By hand: the pads end at y = 1.25; mask opening 0.05, distance 0.2, half a stroke 0.075 make 1.575.
    expect(drawn.silkscreen).toEqual([[[-0.875, -1.575], [0.875, -1.575]], [[-0.875, 1.575], [0.875, 1.575]], [[0.875, -0.325], [0.875, 0.325]]]);
    expect(drawn.courtyard).toMatchObject({ kind: "rect", x: -2.05, y: -1.7, width: 4.1, height: 3.4 });
    expect(drawn.body).toMatchObject({ kind: "rect", x: -0.8, y: -1.45, width: 1.6, height: 2.9 });
    // Left of pad 1, where no other pad is as near.
    expect(drawn.dot).toEqual({ x: -2.275, y: 0.95 });
    expect(drawn.labels).toMatchObject([{ role: "reference", layer: "F.SilkS", anchorY: "bottom" }]);
  });

  test("a chip without room beside its pads gets a frame, which its courtyard holds", () => {
    const { silkscreen, courtyard } = markings({ pads: CHIP, bodyMm: { width: 1, height: 0.5 } });
    expect(silkscreen).toHaveLength(4);
    const [xs, ys] = [0, 1].map((axis) => silkscreen.flat().map((point) => Math.abs(point[axis]!)));
    // Outer edge of the 0.15 mm stroke.
    expect(courtyard).toMatchObject({ x: -1.18, y: -0.72 });
    expect(Math.max(...xs!) + 0.075).toBeLessThanOrEqual(1.18);
    expect(Math.max(...ys!) + 0.075).toBeLessThanOrEqual(0.72);
    // Lines of one's own, or none, leave the courtyard as small as the part allows.
    expect(markings({ pads: CHIP, bodyMm: { width: 1, height: 0.5 }, silkscreen: [] })).toMatchObject({ silkscreen: [], courtyard: { x: -1.03, y: -0.57 } });
  });

  test("a small footprint without a courtyard is judged by its size, not by how large it is shown", () => {
    const preview = buildFootprintRenderModel({ name: "R_0402", pads: CHIP, graphics: [], labels: [], warnings: [] });
    expect(preview.bounds).toMatchObject({ minX: -1, maxX: 1 });
    const { top, source } = placementCourtyardRegionsMm({ ...FOOTPRINT_AT_ORIGIN, footprint: { ...FOOTPRINT_AT_ORIGIN.footprint, preview } }, undefined, 0.25);
    expect(source).toBe("fallback");
    expect([Math.max(...top[0]!.map(({ x }) => x)), Math.max(...top[0]!.map(({ y }) => y))].map((value) => Number(value.toFixed(6)))).toEqual([1.03, 0.57]);
  });
});

describe("the symbol of a new component", () => {
  test("names of pins at the top and the bottom stand inside the body, their numbers beside the pin", () => {
    const pins = [["1", "IN", "left"], ["5", "CONT", "bottom"], ["8", "VCC", "top"]].map(([number, name, side]) => ({ number: number!, name: name!, electricalType: "passive", side: side as "left" }));
    const model = drawnSymbolModel(boxSymbol("T", "U", pins));
    const { minY, maxY } = { minY: Math.min(...model.pins.map((pin) => pin.bodyEnd.y)), maxY: Math.max(...model.pins.map((pin) => pin.bodyEnd.y)) };
    const label = (text: string) => model.labels.find((item) => item.text === text)!;
    // Text turned by 90 degrees runs upwards from "left" and ends at "right".
    expect(label("CONT").at.y).toBeGreaterThan(minY);
    expect(label("CONT").anchorX).toBe("left");
    expect(label("VCC").at.y).toBeLessThan(maxY);
    expect(label("VCC").anchorX).toBe("right");
    expect(label("5").at.y).toBeLessThan(minY);
    expect(label("8").at.y).toBeGreaterThan(maxY);
    for (const [number, name] of [["5", "CONT"], ["8", "VCC"]]) expect(label(number!).at.x).toBeLessThan(label(name!).at.x);
    // The value of a part is written 1.25 letters under the reference: above the outline too.
    const reference = model.labels.find((item) => item.role === "reference")!;
    expect(reference.at.y - 1.25 * reference.fontSizeMm).toBeGreaterThan(maxY);
  });
});
