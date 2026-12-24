import { buildManhattanPathThroughAnchors } from "../../../../shared/schematic-routing/manhattan";
import { expect, it } from "vitest";
import { copyPositionsNm, snapWireWaypointNm } from "./grid";

it("copies use the selected policy without rewriting the source", () => {
  const point = { x: -11_160_000, y: -3_305_000 };
  expect(copyPositionsNm([point], [point], true)).toEqual([
    { x: -8_890_000, y: -1_270_000 },
  ]);
  expect(copyPositionsNm([point], [point], false)).toEqual([
    { x: -8_620_000, y: -765_000 },
  ]);
  expect(point).toEqual({ x: -11_160_000, y: -3_305_000 });
});

it("copies move on together until none of them hides another part", () => {
  const at = (steps: number) => ({ x: steps * 1_270_000, y: steps * 1_270_000 });
  // One step on, the copy of the first would cover the second.
  expect(copyPositionsNm([at(0), at(2)], [at(0), at(2)], true)).toEqual([at(4), at(6)]);
});

it("absorbs a sub-pixel corner jog without moving an off-grid pin", () => {
  const source = { x: -11_160_000, y: -3_305_000 };
  const cursor = { x: -15_114_000, y: -3_327_700 };
  for (const zoom of [9, 40, 100]) {
    for (const grid of [0, 1_270_000]) {
      const corner = snapWireWaypointNm(cursor, source, grid, zoom);
      const target = { x: corner.x, y: -722_000 };
      expect(
        buildManhattanPathThroughAnchors([source, corner, target]),
      ).toEqual([source, { x: corner.x, y: source.y }, target]);
    }
  }
  expect(source).toEqual({ x: -11_160_000, y: -3_305_000 });
});
it("keeps intentional free-placement offsets outside gesture tolerance", () => {
  expect(
    snapWireWaypointNm(
      { x: -15_114_000, y: -3_405_000 },
      { x: -11_160_000, y: -3_305_000 },
      0,
      9,
    ),
  ).toEqual({ x: -15_114_000, y: -3_405_000 });
});
