import type { Point } from "./manhattan";

const CELL_NM = 10_000_000;
/** A longer line would fill more cells than it saves tests. */
const MAX_CELLS = 512;

/**
 * Which lines can come near a point. `near` returns every item whose line runs
 * within `reachNm` of the point, some more, and always in the order in which
 * they were added, so that a loop over it does what a loop over all would do.
 */
export class SegmentGrid<Item> {
  private readonly items: Item[] = [];
  private readonly cells = new Map<string, number[]>();
  /** Too long for the cells, or not finite: near everything. */
  private readonly everywhere: number[] = [];

  constructor(private readonly reachNm = 0) {}

  add(a: Point, b: Point, item: Item): void {
    const id = this.items.push(item) - 1;
    const cell = (value: number) => Math.floor(value / CELL_NM);
    const x0 = cell(Math.min(a.x, b.x) - this.reachNm);
    const x1 = cell(Math.max(a.x, b.x) + this.reachNm);
    const y0 = cell(Math.min(a.y, b.y) - this.reachNm);
    const y1 = cell(Math.max(a.y, b.y) + this.reachNm);
    if (!((x1 - x0 + 1) * (y1 - y0 + 1) <= MAX_CELLS)) {
      this.everywhere.push(id);
      return;
    }
    for (let x = x0; x <= x1; x += 1) {
      for (let y = y0; y <= y1; y += 1) {
        const key = `${x}:${y}`;
        const ids = this.cells.get(key);
        if (ids) ids.push(id);
        else this.cells.set(key, [id]);
      }
    }
  }

  near({ x, y }: Point): Item[] {
    const key = `${Math.floor(x / CELL_NM)}:${Math.floor(y / CELL_NM)}`;
    const ids = this.cells.get(key) ?? [];
    const all =
      this.everywhere.length === 0
        ? ids
        : [...ids, ...this.everywhere].sort((a, b) => a - b);
    return all.map((id) => this.items[id]!);
  }
}
