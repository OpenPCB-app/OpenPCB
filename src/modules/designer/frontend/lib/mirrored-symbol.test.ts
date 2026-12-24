import { expect, it } from "vitest";
import type { SymbolRenderModel } from "../../../../shared/rendering";
import { mirroredSymbol } from "./mirrored-symbol";

const p = (x: number, y: number) => ({ x, y });
const model: SymbolRenderModel = {
  kind: "symbol",
  units: "mm",
  name: "Probe",
  unitCount: 1,
  graphics: [
    { kind: "line", a: p(1, 2), b: p(3, 4), strokeWidthMm: 0.1 },
    { kind: "rect", x: 1, y: 2, width: 3, height: 4, fill: "solid", strokeWidthMm: 0.1 },
    { kind: "circle", center: p(1, 2), radiusMm: 3, fill: "none", strokeWidthMm: 0.1 },
    { kind: "arc3", start: p(1, 0), mid: p(2, 1), end: p(3, 0), strokeWidthMm: 0.1 },
    { kind: "polyline", points: [p(1, 1), p(2, 5)], closed: false, fill: "none", strokeWidthMm: 0.1 },
    { kind: "bezier", points: [p(1, 0), p(2, 1), p(3, 1), p(4, 0)], strokeWidthMm: 0.1 },
  ],
  pins: [
    { id: "1", name: "A", number: "1", electricalType: "passive", unit: 1, anchor: p(-5, 1), bodyEnd: p(-3, 1), rotationDeg: 0 },
  ],
  labels: [
    { id: "n", text: "A", at: p(-3, 1), fontSizeMm: 1, rotationDeg: 0, anchorX: "left", anchorY: "middle" },
  ],
  bounds: { minX: -5, minY: 0, maxX: 4, maxY: 6 },
  warnings: [],
};

it("left and right of everything in the symbol change places", () => {
  const mirrored = mirroredSymbol(model);
  expect(mirrored.graphics).toMatchObject([
    { a: p(-1, 2), b: p(-3, 4) },
    { x: -4, y: 2, width: 3, height: 4 },
    { center: p(-1, 2), radiusMm: 3 },
    { start: p(-1, 0), mid: p(-2, 1), end: p(-3, 0) },
    { points: [p(-1, 1), p(-2, 5)] },
    { points: [p(-1, 0), p(-2, 1), p(-3, 1), p(-4, 0)] },
  ]);
  expect(mirrored.pins[0]).toMatchObject({ anchor: p(5, 1), bodyEnd: p(3, 1) });
  expect(mirrored.labels[0]).toMatchObject({ at: p(3, 1), anchorX: "right" });
  expect(mirrored.bounds).toEqual({ minX: -4, minY: 0, maxX: 5, maxY: 6 });
  expect(mirroredSymbol(mirrored)).toEqual(model);
});
