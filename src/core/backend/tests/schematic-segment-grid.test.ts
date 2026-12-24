import { describe, expect, test } from "bun:test";
import { SegmentGrid } from "../../../shared/schematic-routing/segment-grid";

type Point = { x: number; y: number };

const distance = (p: Point, a: Point, b: Point) => {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const length = dx * dx + dy * dy;
  const t = length ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / length : 0;
  const on = Math.min(1, Math.max(0, t));
  return Math.hypot(a.x + on * dx - p.x, a.y + on * dy - p.y);
};

describe("segment grid", () => {
  test("returns every line near a point, in the order they were added", () => {
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const point = (size: number) => ({
      x: Math.round((random() - 0.5) * size),
      y: Math.round((random() - 0.5) * size),
    });
    for (const reach of [0, 635_000]) {
      const grid = new SegmentGrid<number>(reach);
      const lines: Array<[Point, Point]> = [];
      for (let id = 0; id < 600; id += 1) {
        const a = point(200_000_000);
        const kind = id % 4;
        // Short, orthogonal, a point, and now and then one across everything.
        const b =
          kind === 0
            ? { x: a.x + point(20_000_000).x, y: a.y }
            : kind === 1
              ? { x: a.x, y: a.y + point(80_000_000).y }
              : kind === 2
                ? a
                : point(id % 40 === 3 ? 9_000_000_000 : 200_000_000);
        lines.push([a, b]);
        grid.add(a, b, id);
      }
      let found = 0;
      for (let round = 0; round < 2_000; round += 1) {
        // Half of the points lie on a line, also on the edge of a cell.
        const [a] = lines[round % lines.length]!;
        const p = round % 2 ? point(200_000_000) : { x: a.x + reach, y: a.y };
        const near = grid.near(p);
        expect(near).toEqual([...near].sort((x, y) => x - y));
        for (const [id, line] of lines.entries()) {
          if (distance(p, ...line) > reach) continue;
          found += 1;
          expect(near).toContain(id);
        }
      }
      expect(found).toBeGreaterThan(900);
    }
  });

  test("a line without finite ends is near everything", () => {
    const grid = new SegmentGrid<string>();
    grid.add({ x: 0, y: 0 }, { x: 1, y: 0 }, "first");
    grid.add({ x: Number.NaN, y: 0 }, { x: 1, y: 0 }, "broken");
    grid.add({ x: 0, y: 0 }, { x: 0, y: 1 }, "last");
    expect(grid.near({ x: 0, y: 0 })).toEqual(["first", "broken", "last"]);
    expect(grid.near({ x: 5e8, y: 0 })).toEqual(["broken"]);
  });
});
