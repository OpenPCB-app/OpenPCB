import { DIR_X, DIR_Y, type RouteGrid } from "./grid";
import { MinHeap } from "./min-heap";
import type { PathSearch, SearchInput } from "./search";

/** Grid nodes per block edge; a track's own halo has to fill whole blocks. */
const BLOCK = 4;

/** Ways this much dearer than the cheapest are still worked out exactly. */
const SLACK = 1.5;

/**
 * What is left to the goal, on blocks of the grid: the estimate of the fine
 * search. A block costs what its cheapest node costs, so walls and contested
 * strips count before the search runs into them, and a goal no block leads to
 * cannot be reached on the grid either. Worked out backwards from the goal, as
 * far as ways of about the cheapest cost go.
 */
export class CoarseMap {
  private readonly width: number;
  private readonly height: number;
  private readonly cells: number;
  private readonly rest: Float32Array;
  /** generation * 2 + closed */
  private readonly visit: Uint32Array;
  private readonly factor: Float32Array;
  private readonly factorOf: Uint32Array;
  private readonly change: Float32Array;
  private readonly changeOf: Uint32Array;
  private readonly open = new MinHeap();
  private generation = 0;
  private beyond = 0;
  private input!: SearchInput;
  private startX = 0;
  private startY = 0;
  private readonly offsets: number[];

  constructor(
    private readonly grid: RouteGrid,
    private readonly search: PathSearch,
  ) {
    this.width = Math.ceil(grid.width / BLOCK);
    this.height = Math.ceil(grid.height / BLOCK);
    this.cells = this.width * this.height;
    const blocks = this.cells * grid.layers.length;
    this.rest = new Float32Array(blocks);
    this.visit = new Uint32Array(blocks);
    this.factor = new Float32Array(blocks);
    this.factorOf = new Uint32Array(blocks);
    this.change = new Float32Array(this.cells);
    this.changeOf = new Uint32Array(this.cells);
    this.offsets = DIR_X.map((dx, d) => dx + DIR_Y[d]! * this.width);
  }

  blockOf(node: number): number {
    const { cells, width } = this.grid;
    const layer = Math.floor(node / cells);
    const cell = node - layer * cells;
    const y = Math.floor(cell / width);
    const x = cell - y * width;
    return (
      layer * this.cells +
      Math.floor(y / BLOCK) * this.width +
      Math.floor(x / BLOCK)
    );
  }

  /**
   * `start` = any node of the start; the map grows towards it first. Returns
   * the number of blocks worked out.
   */
  begin(input: SearchInput, goals: Iterable<number>, start: number): number {
    let blocks = 0;
    this.generation += 1;
    this.input = input;
    this.open.clear();
    const block = this.blockOf(start) % this.cells;
    this.startY = Math.floor(block / this.width);
    this.startX = block - this.startY * this.width;
    for (const goal of goals) {
      if (this.visit[goal]! >= this.generation * 2) continue;
      this.visit[goal] = this.generation * 2;
      this.rest[goal] = 0;
      this.open.push(this.ahead(goal), goal);
    }
    this.beyond = Infinity;
    const closed = this.generation * 2 + 1;
    const from = this.blockOf(start);
    while (this.open.size > 0) {
      const block = this.open.pop();
      if (this.visit[block] === closed) continue;
      const key = this.rest[block]! + this.ahead(block);
      this.expand(block);
      blocks += 1;
      if (block === from) this.beyond = key * SLACK + 2 * BLOCK;
      if (key > this.beyond) break;
    }
    return blocks;
  }

  /** Lower bound from a block to the start, so the map stays exact. */
  private ahead(block: number): number {
    const cell = block % this.cells;
    const y = Math.floor(cell / this.width);
    const dx = Math.abs(cell - y * this.width - this.startX);
    const dy = Math.abs(y - this.startY);
    return BLOCK * (Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy));
  }

  /**
   * Cost from this node to the goal, in steps, short of it by about a block;
   * Infinity when nothing leads there.
   */
  restFrom(layer: number, x: number, y: number): number {
    const own =
      layer * this.cells +
      Math.floor(y / BLOCK) * this.width +
      Math.floor(x / BLOCK);
    const here = this.settled(own);
    if (here === 0 || here === Infinity) return here;
    const fx = (x - (BLOCK - 1) / 2) / BLOCK;
    const fy = (y - (BLOCK - 1) / 2) / BLOCK;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const tx = fx - x0;
    const ty = fy - y0;
    let sum = 0;
    for (let k = 0; k < 4; k += 1) {
      const bx = x0 + (k & 1);
      const by = y0 + (k >> 1);
      const weight = (k & 1 ? tx : 1 - tx) * (k >> 1 ? ty : 1 - ty);
      let rest = here;
      if (bx >= 0 && by >= 0 && bx < this.width && by < this.height) {
        const block = layer * this.cells + by * this.width + bx;
        if (block !== own && this.visit[block] === this.generation * 2 + 1) {
          rest = this.rest[block]!;
        }
      }
      sum += weight * rest;
    }
    return Math.max(0, sum - BLOCK);
  }

  /**
   * A way through a block the map left out costs at least `beyond` in all. A
   * provisional route is not worth looking there.
   */
  private settled(block: number): number {
    if (this.visit[block] === this.generation * 2 + 1) return this.rest[block]!;
    if (this.open.size === 0) return Infinity;
    if (this.input.costs.present !== Infinity) return this.beyond;
    return Math.max(0, this.beyond - this.ahead(block));
  }

  private expand(block: number): void {
    const { visit, rest, input } = this;
    const open = this.generation * 2;
    if (visit[block] === open + 1) return;
    visit[block] = open + 1;
    const layer = Math.floor(block / this.cells);
    const cell = block - layer * this.cells;
    const y = Math.floor(cell / this.width);
    const x = cell - y * this.width;
    const base = rest[block]!;
    const reach = (next: number, cost: number): void => {
      if (visit[next]! >= open && rest[next]! <= cost) return;
      visit[next] = open;
      rest[next] = Math.fround(cost);
      this.open.push(cost + this.ahead(next), next);
    };
    if ((input.trackLayers & (1 << layer)) !== 0) {
      // Backwards: the step costs what entering this block costs.
      const step = BLOCK * this.factorAt(block);
      if (step === Infinity) return;
      for (let d = 0; d < 8; d += 1) {
        const nx = x + DIR_X[d]!;
        const ny = y + DIR_Y[d]!;
        if (nx < 0 || ny < 0 || nx >= this.width || ny >= this.height) continue;
        const next = block + this.offsets[d]!;
        if (visit[next] === open + 1) continue;
        if (this.factorAt(next) === Infinity) continue;
        reach(next, base + ((d & 1) === 0 ? step : step * Math.SQRT2));
      }
    }
    const layers = this.grid.layers.length;
    if (layers < 2) return;
    const change = this.changeAt(cell);
    if (change === Infinity) return;
    for (let l = 0; l < layers; l += 1) {
      const next = l * this.cells + cell;
      if (l === layer || visit[next] === open + 1) continue;
      if (this.factorAt(next) === Infinity) continue;
      reach(next, base + change);
    }
  }

  /** Cheapest cost factor per step in a block, Infinity where none passes. */
  private factorAt(block: number): number {
    if (this.factorOf[block] === this.generation) return this.factor[block]!;
    const { grid, input } = this;
    const { net, field, costs } = input;
    const { trackHistory, planeNet } = this.search;
    const layer = Math.floor(block / this.cells);
    const cell = block - layer * this.cells;
    const by = Math.floor(cell / this.width);
    const x0 = (cell - by * this.width) * BLOCK;
    const x1 = Math.min(grid.width, x0 + BLOCK);
    const y1 = Math.min(grid.height, (by + 1) * BLOCK);
    let least = Infinity;
    scan: for (let y = by * BLOCK; y < y1; y += 1) {
      const row = layer * grid.cells + y * grid.width;
      for (let n = row + x0; n < row + x1; n += 1) {
        const owner = field.tracks[n]!;
        if (owner !== 0 && owner !== net) continue;
        const use = field.trackUse[n]!;
        if (use > 0 && costs.present === Infinity) continue;
        const cover = planeNet[n]!;
        let factor = cover !== 0 && cover !== net ? 1 + costs.plane[layer]! : 1;
        if (costs.present !== Infinity) {
          factor *= 1 + costs.history * trackHistory[n]!;
          if (use > 0) factor *= 1 + costs.present * use;
        }
        if (factor < least) least = factor;
        if (least === 1) break scan;
      }
    }
    this.factor[block] = least;
    this.factorOf[block] = this.generation;
    return least;
  }

  private changeAt(cell: number): number {
    if (this.changeOf[cell] === this.generation) return this.change[cell]!;
    const { grid, input } = this;
    const { net, field, costs } = input;
    const { viaHistory } = this.search;
    const by = Math.floor(cell / this.width);
    const x0 = (cell - by * this.width) * BLOCK;
    const x1 = Math.min(grid.width, x0 + BLOCK);
    const y1 = Math.min(grid.height, (by + 1) * BLOCK);
    let least = Infinity;
    scan: for (let y = by * BLOCK; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const c = y * grid.width + x;
        const owner = field.vias[c]!;
        if (owner !== 0 && owner !== net) continue;
        const use = field.viaUse[c]!;
        if (use > 0 && costs.present === Infinity) continue;
        let cost = costs.via;
        if (costs.present !== Infinity) {
          cost *= 1 + costs.history * viaHistory[c]!;
          if (use > 0) cost *= 1 + costs.present * use;
        }
        if (cost < least) least = cost;
        if (least === costs.via) break scan;
      }
    }
    this.change[cell] = least;
    this.changeOf[cell] = this.generation;
    return least;
  }
}
