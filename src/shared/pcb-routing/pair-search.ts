import { DIR_X, DIR_Y, type RouteGrid } from "./autoroute/grid";
import { MinHeap } from "./autoroute/min-heap";
import { NM } from "./autoroute/shape";
import {
  stepLength,
  viaReachNm,
  type LaneSizes,
  type Line,
  type Side,
  type ViaKind,
} from "./pair-lanes";
import type { PointNm } from "./types";

/** A corner of the centre line shifts the inner corner by this much of the pitch. */
export const CORNER_SHIFT = Math.tan(Math.PI / 8) / 2;
/** In mm of track. A via costs about what the autorouter would go around for it, twice. */
const VIA_COST_MM = 10;
const TURN_COST_PITCHES = 0.5;
/** Weight of what is left. The way costs at most this much more than the best one, for a fraction of the time. */
const AHEAD = 1.03;
/** Many times what a way through a maze on a large board takes; without a limit a hopeless search goes on for a minute. */
const MAX_EXPANSIONS = 300_000;

/** A way out of the two pads of one end, up to where the pair runs side by side. */
export interface Exit {
  layer: number;
  /** Direction away from the pads. */
  dir: number;
  /** Side of the P track when it leaves in `dir`. */
  side: Side;
  cell: number;
  /** How far the tracks run straight out of the pads. */
  straightNm: number;
  /** From the middle of the pads to `cell`. */
  reachNm: number;
  cost: number;
}

/** A straight piece of the centre line. */
export interface Run {
  layer: number;
  line: Line;
}

export interface Change {
  kind: ViaKind;
  /** Runs before it. */
  after: number;
  center: Line;
}

/** A way from pads to pads on the grid. */
export interface Found {
  kind: "found";
  runs: Run[];
  changes: Change[];
  start: Exit;
  goal: Exit;
  lengthNm: number;
}

/** How far a search got, within a layer. */
interface Place {
  cell: number;
  stage: number;
  cost: number;
}

/** Where the centre line of the pair may run. */
export interface PairField {
  grid: RouteGrid;
  /** Per node what a step to it costs; 0 = the pair does not fit with its centre there. */
  open: Uint8Array;
  /** Per cell, a bit per axis (0°, 45°, 90°, 135°) on which two vias side by side seem to fit. */
  viaAxes: Uint8Array;
}

export interface SearchSizes {
  lane: LaneSizes;
  pitch: number;
  /** No track may have a piece shorter than this. */
  leastPiece: number;
}

/** Whether the copper of a via change fits, exactly. */
export type ChangeFits = (
  runs: readonly [Run, Run],
  change: Change,
  side: Side,
  ends: { from: PointNm; to: PointNm },
) => boolean;

const stateOf = (place: number, dir: number, side: Side): number =>
  place * 16 + dir * 2 + (side === 1 ? 1 : 0);

export const pointOf = (grid: RouteGrid, cell: number): PointNm => ({
  x: grid.originX + (cell % grid.width) * grid.step,
  y: grid.originY + Math.floor(cell / grid.width) * grid.step,
});

export function nearestCell(grid: RouteGrid, { x, y }: PointNm): number | null {
  const ix = Math.round((x - grid.originX) / grid.step);
  const iy = Math.round((y - grid.originY) / grid.step);
  return ix < 0 || iy < 0 || ix >= grid.width || iy >= grid.height
    ? null
    : iy * grid.width + ix;
}

/** Looks for the cheapest way of a pair: over cells, layers, directions and the side P is on. */
export class PairSearch {
  constructor(
    private readonly field: PairField,
    private readonly sizes: SearchSizes,
    private readonly fits: ChangeFits,
  ) {}

  /** The cell `steps` further in a direction, or -1. */
  private neighbour(cell: number, dir: number, steps = 1): number {
    const { width, height } = this.field.grid;
    const x = (cell % width) + DIR_X[dir]! * steps;
    const y = Math.floor(cell / width) + DIR_Y[dir]! * steps;
    return x < 0 || y < 0 || x >= width || y >= height ? -1 : y * width + x;
  }

  /**
   * Least cost from every place to the nearest seed, as far as the search for
   * `until` got; places further away get the cost it ended with. A place is a
   * node, plus the number of nodes where P is on the left.
   */
  flood(
    seeds: ReadonlyArray<{ place: number; cost: number }>,
    until: ReadonlySet<number>,
    stepCost: (node: number) => number,
    maySwap: boolean,
  ): { costs: Float64Array; came: Int32Array } {
    const { grid, viaAxes } = this.field;
    const layerCount = grid.layers.length;
    const nodes = grid.cells * layerCount;
    const costs = new Float64Array(2 * nodes).fill(Infinity);
    const came = new Int32Array(costs.length).fill(-1);
    const heap = new MinHeap();
    for (const { place, cost } of seeds) {
      if (cost >= costs[place]!) continue;
      costs[place] = cost;
      heap.push(cost, place);
    }
    const left = new Set(until);
    const done = new Uint8Array(costs.length);
    while (heap.size > 0) {
      const place = heap.pop();
      if (done[place]) continue;
      done[place] = 1;
      const cost = costs[place]!;
      if (left.delete(place) && left.size === 0) {
        for (let i = 0; i < costs.length; i += 1) if (!done[i]) costs[i] = cost;
        break;
      }
      const node = place % nodes;
      const cell = node % grid.cells;
      const relax = (next: number, extra: number) => {
        if (cost + extra >= costs[next]!) return;
        costs[next] = cost + extra;
        came[next] = place;
        heap.push(cost + extra, next);
      };
      for (let dir = 0; dir < 8; dir += 1) {
        const to = this.neighbour(cell, dir);
        if (to < 0) continue;
        const factor = stepCost(node - cell + to);
        if (factor < Infinity)
          relax(place - cell + to, grid.step * stepLength(dir) * factor);
      }
      if (!viaAxes[cell]) continue;
      for (let layer = 0; layer < layerCount; layer += 1) {
        const to = layer * grid.cells + cell;
        if (to === node || stepCost(to) === Infinity) continue;
        relax(place - node + to, VIA_COST_MM * NM);
        if (maySwap) relax((place < nodes ? nodes : 0) + to, VIA_COST_MM * NM);
      }
    }
    return { costs, came };
  }

  /** Best first over node, direction and side, led by what the way costs without turns. */
  find(
    starts: readonly Exit[],
    goals: readonly Exit[],
    stops: readonly number[],
    maySwap: boolean,
  ): Found | { kind: "none" | "effort" } {
    const { grid, open, viaAxes } = this.field;
    const layerCount = grid.layers.length;
    const nodes = grid.cells * layerCount;
    const free = (node: number) => open[node] || Infinity;
    const placeOf = (node: number, side: Side) =>
      node + (side === 1 ? nodes : 0);

    // What is left from each stage on, from the last to the first.
    const rest: Float64Array[] = [];
    // The pair arrives against the way out of the pads, so left is right.
    let seeds = goals.map(({ layer, cell, side, cost }) => ({
      place: placeOf(layer * grid.cells + cell, -side as Side),
      cost,
    }));
    for (let stage = stops.length; stage >= 0; stage -= 1) {
      const until = new Set(
        stage === 0
          ? starts.map(({ layer, cell, side }) =>
              placeOf(layer * grid.cells + cell, side),
            )
          : grid.layers.flatMap((_, layer) =>
              ([1, -1] as const).flatMap((side) => {
                const node = layer * grid.cells + stops[stage - 1]!;
                return open[node] ? [placeOf(node, side)] : [];
              }),
            ),
      );
      if (!maySwap)
        for (const place of until)
          if (!seeds.some((seed) => seed.place >= nodes === place >= nodes))
            until.delete(place);
      const { costs } = this.flood(seeds, until, free, maySwap);
      rest[stage] = costs;
      seeds = [...until]
        .map((place) => ({ place, cost: costs[place]! }))
        .filter(({ cost }) => cost < Infinity);
      if (!seeds.length) return { kind: "none" };
    }

    const goalAt = new Map(
      goals.map((goal) => [
        stateOf(
          stops.length * nodes + goal.layer * grid.cells + goal.cell,
          (goal.dir + 4) & 7,
          -goal.side as Side,
        ),
        goal,
      ]),
    );
    const best = new Map<number, number>();
    const parent = new Map<number, number>();
    const closed = new Set<number>();
    const heap = new MinHeap();
    const turnCost = TURN_COST_PITCHES * this.sizes.pitch;
    /** Where a step to the side turns back, on the way to a state. */
    const bends = new Map<number, number>();
    /** What waits until nothing cheaper is left: the end, and via changes, whose copper takes long to check. */
    const later: Array<{
      state: number;
      cost: number;
      from: number;
      fits: (() => boolean) | null;
    }> = [];
    const aheadOf = (state: number) => {
      const place = state >> 4;
      return rest[Math.floor(place / nodes)]![
        placeOf(place % nodes, state & 1 ? 1 : -1)
      ]!;
    };
    const push = (state: number, cost: number, from: number, bend?: number) => {
      if (cost >= (best.get(state) ?? Infinity)) return;
      const ahead = aheadOf(state);
      if (ahead === Infinity) return;
      best.set(state, cost);
      parent.set(state, from);
      if (bend === undefined) bends.delete(state);
      else bends.set(state, bend);
      heap.push(cost + AHEAD * ahead, state);
    };
    const enter = (stage: number, node: number) =>
      (stage < stops.length && node % grid.cells === stops[stage]
        ? stage + 1
        : stage) *
        nodes +
      node;
    for (const { layer, cell, dir, side, cost } of starts)
      push(stateOf(enter(0, layer * grid.cells + cell), dir, side), cost, -1);

    while (heap.size > 0) {
      const state = heap.pop();
      if (state < 0) {
        const item = later[-1 - state]!;
        if (!item.fits)
          return this.trace(
            item.state,
            parent,
            bends,
            nodes,
            starts,
            goalAt.get(item.state)!,
          );
        if (item.cost < (best.get(item.state) ?? Infinity) && item.fits())
          push(item.state, item.cost, item.from);
        continue;
      }
      if (closed.has(state)) continue;
      closed.add(state);
      if (closed.size > MAX_EXPANSIONS) return { kind: "effort" };
      const cost = best.get(state)!;
      // What the way into the pads costs is known only here: another one may still be better.
      const goal = goalAt.get(state);
      if (goal)
        heap.push(
          cost + goal.cost,
          -later.push({ state, cost, from: -1, fits: null }),
        );
      const [dir, side, place] = [
        (state >> 1) & 7,
        (state & 1 ? 1 : -1) as Side,
        state >> 4,
      ];
      const [stage, node] = [Math.floor(place / nodes), place % nodes];
      const cell = node % grid.cells;
      const base = node - cell;
      const run = (from: Place, along: number, steps: number): Place | null => {
        let { cell: to, stage: at, cost: sum } = from;
        for (let left = steps; left > 0; left -= 1) {
          to = this.neighbour(to, along);
          if (to < 0 || !open[base + to]) return null;
          sum += grid.step * stepLength(along) * open[base + to]!;
          at = Math.floor(enter(at, base + to) / nodes);
        }
        return { cell: to, stage: at, cost: sum };
      };
      const arrive = (
        to: Place | null,
        along: number,
        turns: number,
        bend?: number,
      ) => {
        if (to)
          push(
            stateOf(to.stage * nodes + base + to.cell, along, side),
            to.cost + turns * turnCost,
            state,
            bend,
          );
      };
      const here = { cell, stage, cost };
      arrive(run(here, dir, 1), dir, 0);
      for (const turn of [1, 7]) {
        const next = (dir + turn) & 7;
        const { turned, back } = this.straightSteps(next);
        arrive(run(here, next, turned), next, 1);
        // A step to the side: both tracks keep their full length on it, so it may be shorter.
        for (let steps = back; steps < turned; steps += 1) {
          const bend = run(here, next, steps);
          arrive(
            bend && run(bend, dir, this.straightSteps(dir).turned),
            dir,
            2,
            bend
              ? stateOf(stage * nodes + base + bend.cell, next, side)
              : undefined,
          );
        }
      }
      if (layerCount === 1) continue;
      for (const kind of maySwap
        ? (["beside", "swap"] as const)
        : (["beside"] as const)) {
        const half = this.changeSteps(kind, dir);
        const [middleCell, to] = [
          this.neighbour(cell, dir, half),
          this.neighbour(cell, dir, 2 * half),
        ];
        if (to < 0) continue;
        // Two vias one behind the other stand on the axis across.
        if (
          !(
            viaAxes[middleCell]! &
            (1 << ((kind === "beside" ? dir : dir + 2) & 3))
          )
        )
          continue;
        for (let layer = 0; layer < layerCount; layer += 1) {
          const target = layer * grid.cells + to;
          if (target - to === base || !open[target]) continue;
          const next = stateOf(
            enter(stage, target),
            dir,
            (kind === "swap" ? -side : side) as Side,
          );
          const nextCost =
            cost +
            half * grid.step * stepLength(dir) * (open[node]! + open[target]!) +
            VIA_COST_MM * NM;
          if (nextCost >= (best.get(next) ?? Infinity)) continue;
          const fits = () => {
            const [from, center, end] = [cell, middleCell, to].map((c) =>
              pointOf(grid, c),
            );
            return this.fits(
              [
                { layer: base / grid.cells, line: { at: from!, dir } },
                { layer, line: { at: end!, dir } },
              ],
              { kind, center: { at: center!, dir }, after: 0 },
              side,
              { from: from!, to: end! },
            );
          };
          heap.push(
            nextCost + AHEAD * aheadOf(next),
            -later.push({ state: next, cost: nextCost, from: state, fits }),
          );
        }
      }
    }
    return { kind: "none" };
  }

  /** Grid steps after a turn before the next one may follow: on to the same side, or back. */
  private straightSteps(dir: number): { turned: number; back: number } {
    const step = this.field.grid.step * stepLength(dir);
    return {
      turned: Math.ceil(
        (2 * CORNER_SHIFT * this.sizes.pitch + this.sizes.leastPiece) / step,
      ),
      back: Math.ceil(this.sizes.leastPiece / step),
    };
  }

  /** Grid steps the pair runs straight before and after the middle of a via change. */
  private changeSteps(kind: ViaKind, dir: number): number {
    const reach =
      viaReachNm(kind, this.sizes.lane) +
      CORNER_SHIFT * this.sizes.pitch +
      this.sizes.leastPiece;
    return Math.ceil(reach / (this.field.grid.step * stepLength(dir)));
  }

  private trace(
    goalState: number,
    parent: ReadonlyMap<number, number>,
    bends: ReadonlyMap<number, number>,
    nodes: number,
    starts: readonly Exit[],
    goal: Exit,
  ): Found {
    const states: number[] = [];
    for (let state = goalState; state !== -1; state = parent.get(state)!)
      states.push(state, ...(bends.has(state) ? [bends.get(state)!] : []));
    states.reverse();
    const { grid } = this.field;
    const at = (state: number) => {
      const node = (state >> 4) % nodes;
      return {
        cell: node % grid.cells,
        layer: Math.floor(node / grid.cells),
        dir: (state >> 1) & 7,
        side: (state & 1 ? 1 : -1) as Side,
      };
    };
    const first = at(states[0]!);
    const start = starts.find(
      (item) =>
        item.cell === first.cell &&
        item.layer === first.layer &&
        item.dir === first.dir,
    )!;
    const runs: Run[] = [
      {
        layer: first.layer,
        line: { at: pointOf(grid, first.cell), dir: first.dir },
      },
    ];
    const changes: Change[] = [];
    let lengthNm = start.reachNm + goal.reachNm;
    for (let i = 1; i < states.length; i += 1) {
      const [a, b] = [at(states[i - 1]!), at(states[i]!)];
      const [from, to] = [pointOf(grid, a.cell), pointOf(grid, b.cell)];
      lengthNm += Math.hypot(to.x - from.x, to.y - from.y);
      if (a.layer !== b.layer) {
        changes.push({
          kind: a.side === b.side ? "beside" : "swap",
          after: runs.length - 1,
          center: {
            at: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 },
            dir: b.dir,
          },
        });
        runs.push({ layer: b.layer, line: { at: to, dir: b.dir } });
      } else if (b.dir !== runs.at(-1)!.line.dir) {
        runs.push({ layer: b.layer, line: { at: from, dir: b.dir } });
      }
    }
    return { kind: "found", runs, changes, start, goal, lengthNm };
  }
}
