import { expect, it } from "vitest";
import { mirroredLeftRight, turned, type Orientation } from "./part-orientation";

/** Where a point of the symbol lands: mirror first, then turn (as the canvas draws it). */
const onSheet = ({ rotationDeg, mirrored }: Orientation, x: number, y: number) => {
  const turn = (rotationDeg * Math.PI) / 180;
  const localX = mirrored ? -x : x;
  return {
    x: Math.round(localX * Math.cos(turn) - y * Math.sin(turn)),
    y: Math.round(localX * Math.sin(turn) + y * Math.cos(turn)),
  };
};

it("turns in quarter steps in both directions", () => {
  expect(turned(270, 90)).toBe(0);
  expect(turned(0, -90)).toBe(270);
  expect(turned(50, 90)).toBe(180);
});

it("mirrors left and right on the sheet at every rotation, and twice is nothing", () => {
  for (const mirrored of [false, true])
    for (const rotationDeg of [0, 90, 180, 270] as const) {
      const before: Orientation = { rotationDeg, mirrored };
      const after = mirroredLeftRight(before);
      const [from, to] = [onSheet(before, 3, 1), onSheet(after, 3, 1)];
      expect([to.x + from.x, to.y - from.y]).toEqual([0, 0]);
      expect(mirroredLeftRight(after)).toEqual(before);
    }
});
