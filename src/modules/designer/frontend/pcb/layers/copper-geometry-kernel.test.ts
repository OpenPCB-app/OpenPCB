import { describe, expect, test } from "vitest";
import type { PathD, PathsD } from "clipper2-ts";
import {
  area,
  difference,
  offsetRound,
  splitIslands,
  union,
} from "./copper-geometry-kernel";

/** Axis-aligned rectangle (CCW) as a Clipper PathD, centred at (cx,cy). */
function rect(cx: number, cy: number, w: number, h: number): PathD {
  const hw = w / 2;
  const hh = h / 2;
  return [
    { x: cx - hw, y: cy - hh },
    { x: cx + hw, y: cy - hh },
    { x: cx + hw, y: cy + hh },
    { x: cx - hw, y: cy + hh },
  ];
}

describe("copper-geometry-kernel", () => {
  // S5 dropped `toShapes` / `CopperIsland.shape`: the kernel runs on the Bun
  // backend and may not import `three` (copper-pour contract §8). The island
  // nesting these tests exercise is unchanged — it is now read off `paths`.
  test("splitIslands of a square → 1 island, no holes", () => {
    const islands = splitIslands([rect(0, 0, 10, 10)]);
    expect(islands).toHaveLength(1);
    expect(islands[0]!.paths).toHaveLength(1);
  });

  test("difference carves a hole (annulus) and splitIslands preserves it", () => {
    const annulus: PathsD = difference(
      [rect(0, 0, 10, 10)],
      [rect(0, 0, 4, 4)],
    );
    expect(area(annulus)).toBeCloseTo(100 - 16, 1);
    const islands = splitIslands(annulus);
    expect(islands).toHaveLength(1);
    expect(islands[0]!.paths).toHaveLength(2); // outer + 1 hole
  });

  test("union merges overlapping rectangles into one shape", () => {
    const merged = union([rect(-2, 0, 6, 6)], [rect(2, 0, 6, 6)]);
    // 6×6 + 6×6 − 2×6 overlap = 36 + 36 − 12 = 60.
    expect(area(merged)).toBeCloseTo(60, 1);
    expect(splitIslands(merged)).toHaveLength(1);
  });

  test("offsetRound: +δ grows + rounds corners, −δ shrinks", () => {
    const grown = offsetRound([rect(0, 0, 10, 10)], 1);
    expect(area(grown)).toBeGreaterThan(100);
    // Rounded corners → far more than the 4 original vertices.
    expect(grown[0]!.length).toBeGreaterThan(8);
    const shrunk = offsetRound([rect(0, 0, 10, 10)], -1);
    expect(area(shrunk)).toBeLessThan(100);
    expect(area(shrunk)).toBeGreaterThan(0);
  });

  test("fail-closed / empty-input invariants", () => {
    expect(splitIslands([])).toHaveLength(0);
    expect(union()).toHaveLength(0);
    expect(difference([rect(0, 0, 4, 4)], [])).toHaveLength(1);
    // Degenerate zero-area ring → no shape.
    const degenerate: PathD = [
      { x: 0, y: 0 },
      { x: 0, y: 0 },
      { x: 0, y: 0 },
    ];
    expect(splitIslands([degenerate])).toHaveLength(0);
  });
});
