import { describe, expect, test } from "bun:test";
import { fitTo45 } from "./track-path";

const mm = (points: Array<[number, number]>) => points.map(([x, y]) => ({ x: Math.round(x * 1e6), y: Math.round(y * 1e6) }));
const fit = (points: Array<[number, number]>) => fitTo45(mm(points)).map(({ x, y }) => [x / 1e6, y / 1e6]);

describe("fitTo45", () => {
  test("leaves a path that fits alone", () => {
    expect(fit([[0, 0], [5, 0], [7, 2], [7, 9]])).toEqual([[0, 0], [5, 0], [7, 2], [7, 9]]);
  });

  test("puts bends in line with the pads at both ends", () => {
    expect(fit([[9.225, 20], [9.2, 23], [14.2, 23], [14.225, 20]])).toEqual([[9.225, 20], [9.225, 23], [14.225, 23], [14.225, 20]]);
  });

  test("splits an odd angle so that the path turns least", () => {
    // Coming from the left, going on to the right: straight on first, then diagonally.
    expect(fit([[0, 0], [2, 0], [6, 1], [9, 1]])).toEqual([[0, 0], [2, 0], [5, 0], [6, 1], [9, 1]]);
    // Coming up, going on to the right: the diagonal first avoids a right angle.
    expect(fit([[2, -3], [2, 0], [6, 1], [9, 1]])).toEqual([[2, -3], [2, 0], [3, 1], [6, 1], [9, 1]]);
  });

  test("never moves the ends", () => {
    const path = fit([[0, 0], [0.03, 4]]);
    expect(path[0]).toEqual([0, 0]);
    expect(path.at(-1)).toEqual([0.03, 4]);
    expect(path).toHaveLength(3);
  });
});
