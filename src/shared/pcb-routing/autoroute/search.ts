import { CoarseMap } from "./coarse-map";
import { DIR_X, DIR_Y, type RouteGrid } from "./grid";
import { MinHeap } from "./min-heap";

/** Roles a node plays in one search. */
const START = 1;
const TARGET = 2;
const FORBIDDEN = 3;

/**
 * While space is contested a route is provisional, so its search may settle for
 * 15 % over the cheapest.
 */
const CONTESTED_WEIGHT = 1.15;

/** An end that is shut in within this many nodes is found out beforehand. */
const POCKET_NODES = 1000;

/** `cameFrom` values: 0-7 a direction, then these. */
const FROM_START = 8;
const FROM_LAYER = 16;

export interface SearchField {
  tracks: Int16Array;
  vias: Int16Array;
  mask: Int16Array;
  trackUse: Uint8Array;
  viaUse: Uint8Array;
}

export interface SearchCosts {
  /** All in grid steps. */
  via: number;
  turn45: number;
  turn90: number;
  /**
   * Per grid layer, the extra factor per step where another net's zone covers
   * it; Infinity = no track may run there.
   */
  plane: readonly number[];
  /** Extra factor per step where the track would show in a mask opening. */
  mask: number;
  /** Cost factor per route already using a node; Infinity = never share. */
  present: number;
  history: number;
}

export interface SearchInput {
  net: number;
  field: SearchField;
  costs: SearchCosts;
  /** Two via centres of one net keep at least this distance, in steps. */
  viaSpacing: number;
  /** Cells of the net's vias outside this route. */
  ownVias: readonly number[];
  /** Bounds of the target nodes; null = anywhere (a zone). */
  goal: { x0: number; y0: number; x1: number; y1: number } | null;
  /** Bit per grid layer that has a target node. */
  goalLayers: number;
  /** Bit per grid layer tracks may run on; the others only take a via. */
  trackLayers: number;
  /** Direction the route already runs in at its start, or -1. */
  startDirection: number;
}

type FloodInput = Pick<SearchInput, "net" | "field" | "trackLayers"> & {
  costs: Pick<SearchCosts, "present" | "plane">;
};

export interface FoundPath {
  /** Start to target. A layer change repeats the cell on the next layer. */
  nodes: number[];
  cost: number;
}

/**
 * A* over (cell, layer). Every array lives as long as the run: a search is
 * started by a new generation number, never by clearing memory.
 */
export class PathSearch {
  expansions = 0;
  searches = 0;
  aborted = false;

  readonly trackHistory: Float32Array;
  readonly viaHistory: Float32Array;
  /** Net whose zone covers a node: 0 none, -1 a net that is not routed. */
  readonly planeNet: Int16Array;
  /** Zone island at a node, 0 = none. */
  readonly islandAt: Int16Array;
  private islandGoal = new Uint32Array(0);

  private readonly cost: Float32Array;
  /** generation * 2 + closed */
  private readonly visit: Uint32Array;
  private readonly cameFrom: Uint8Array;
  /** generation * 4 + role */
  private readonly role: Uint32Array;
  private readonly exits: Uint8Array;
  /** Track still to draw past a target node, in steps. */
  private readonly leads: Float32Array;
  private generation = 0;

  private readonly open = new MinHeap();
  private readonly coarse: CoarseMap;
  private readonly targets: number[] = [];
  private readonly targetIslands: number[] = [];
  private islandBlocks: number[][] = [];
  private readonly floodSeen: Uint32Array;
  private floodRun = 0;

  constructor(
    readonly grid: RouteGrid,
    private readonly shouldStop: () => boolean,
  ) {
    const nodes = grid.cells * grid.layers.length;
    this.cost = new Float32Array(nodes);
    this.visit = new Uint32Array(nodes);
    this.cameFrom = new Uint8Array(nodes);
    this.role = new Uint32Array(nodes);
    this.exits = new Uint8Array(nodes);
    this.leads = new Float32Array(nodes);
    this.trackHistory = new Float32Array(nodes);
    this.viaHistory = new Float32Array(grid.cells);
    this.planeNet = new Int16Array(nodes);
    this.islandAt = new Int16Array(nodes);
    this.floodSeen = new Uint32Array(nodes);
    this.coarse = new CoarseMap(grid, this);
  }

  /** Call once the islands are painted into `islandAt`. */
  setIslandCount(count: number): void {
    this.islandGoal = new Uint32Array(count + 1);
    this.islandBlocks = Array.from({ length: count + 1 }, () => []);
    if (count <= 1) return;
    const last = new Int32Array(count + 1).fill(-1);
    for (let n = 0; n < this.islandAt.length; n += 1) {
      const island = this.islandAt[n]!;
      if (island === 0) continue;
      const block = this.coarse.blockOf(n);
      if (last[island] === block) continue;
      last[island] = block;
      this.islandBlocks[island]!.push(block);
    }
  }

  /** Opens a new search; the roles below apply to it only. */
  begin(): void {
    this.generation += 1;
    this.searches += 1;
    this.open.clear();
    this.targets.length = 0;
    this.targetIslands.length = 0;
    this.aborted = false;
  }

  /** `exits` = bit per direction in which a track may leave this node. */
  addStart(node: number, exits: number, extraCost: number): void {
    const g = this.generation;
    if (this.role[node] === g * 4 + START && this.cost[node]! <= extraCost) {
      return;
    }
    this.role[node] = g * 4 + START;
    this.exits[node] = exits;
    this.visit[node] = g * 2;
    this.cameFrom[node] = FROM_START;
    this.cost[node] = extraCost;
  }

  addTarget(node: number, exits: number, lead: number): void {
    const known = this.role[node] === this.generation * 4 + TARGET;
    if (!known) this.targets.push(node);
    this.leads[node] = known ? Math.min(this.leads[node]!, lead) : lead;
    this.role[node] = this.generation * 4 + TARGET;
    this.exits[node] = known ? this.exits[node]! | exits : exits;
  }

  forbid(node: number): void {
    this.role[node] = this.generation * 4 + FORBIDDEN;
  }

  addTargetIsland(island: number): void {
    this.islandGoal[island] = this.generation;
    this.targetIslands.push(island);
  }

  isTarget(node: number): boolean {
    if (this.role[node] === this.generation * 4 + TARGET) return true;
    const island = this.islandAt[node]!;
    return island > 0 && this.islandGoal[island] === this.generation;
  }

  run(input: SearchInput, starts: Iterable<number>): FoundPath | null {
    const { grid, generation, cost, visit, cameFrom, role, exits, leads } =
      this;
    const { coarse } = this;
    const { cells, width, height } = grid;
    const layerCount = grid.layers.length;
    const { net, field, goal, goalLayers } = input;
    const { tracks, vias, mask, trackUse, viaUse } = field;
    const { trackHistory, viaHistory, planeNet } = this;
    const {
      via: viaCost,
      turn45,
      turn90,
      plane,
      mask: maskCost,
      present,
      history,
    } = input.costs;
    const hard = present === Infinity;
    const unsettled = generation * 2;
    const closed = unsettled + 1;
    const startRole = generation * 4 + START;
    const targetRole = generation * 4 + TARGET;
    const forbiddenRole = generation * 4 + FORBIDDEN;
    const SQRT2 = Math.SQRT2;
    const offset = DIR_X.map((dx, d) => dx + DIR_Y[d]! * width);
    const weight = hard ? 1 : CONTESTED_WEIGHT;
    const spacingSq = input.viaSpacing * input.viaSpacing;

    const heuristic = (layer: number, x: number, y: number): number => {
      let h = (goalLayers & (1 << layer)) === 0 ? viaCost : 0;
      if (goal !== null) {
        const dx = x < goal.x0 ? goal.x0 - x : x > goal.x1 ? x - goal.x1 : 0;
        const dy = y < goal.y0 ? goal.y0 - y : y > goal.y1 ? y - goal.y1 : 0;
        h += dx > dy ? dx + (SQRT2 - 1) * dy : dy + (SQRT2 - 1) * dx;
      }
      const rest = coarse.restFrom(layer, x, y);
      return (rest > h ? rest : h) * weight;
    };

    const first = [...starts].filter(
      (node) => role[node] === startRole && !(hard && trackUse[node]! > 0),
    );
    if (first.length === 0) return null;
    const fromStart = (n: number): boolean => role[n] === startRole;
    const fromGoal = (n: number): boolean => this.isTarget(n);
    for (const [seeds, other] of [
      [this.targetIslands.length === 0 ? this.targets : [], fromStart],
      [first, fromGoal],
    ] as const) {
      if (seeds.length === 0) continue;
      const { nodes, shut } = this.flood(input, seeds, other, POCKET_NODES);
      this.expansions += nodes.length;
      if (shut) return null;
    }
    this.expansions += coarse.begin(input, this.goalBlocks(), first[0]!);

    for (const node of first) {
      const layer = Math.floor(node / cells);
      const cell = node - layer * cells;
      const y = Math.floor(cell / width);
      const h = heuristic(layer, cell - y * width, y);
      if (h !== Infinity) this.open.push(cost[node]! + h, node);
    }

    while (this.open.size > 0) {
      const node = this.open.pop();
      if (visit[node] === closed) continue;
      visit[node] = closed;
      this.expansions += 1;
      if ((this.expansions & 2047) === 0 && this.shouldStop()) {
        this.aborted = true;
        return null;
      }
      const from = cameFrom[node]!;
      if (from !== FROM_START && this.isTarget(node)) return this.trace(node);

      const layer = Math.floor(node / cells);
      const cell = node - layer * cells;
      const y = Math.floor(cell / width);
      const x = cell - y * width;
      const g = cost[node]!;
      const isStart = from === FROM_START;
      const covered = plane[layer]!;
      const heading = isStart ? input.startDirection : from < 8 ? from : -1;
      const leave =
        (input.trackLayers & (1 << layer)) === 0
          ? 0
          : isStart
            ? exits[node]!
            : 255;

      for (let d = 0; d < 8; d += 1) {
        if ((leave & (1 << d)) === 0) continue;
        let turn = 0;
        if (heading >= 0 && heading !== d) {
          const diff = (d - heading) & 7;
          if (diff === 1 || diff === 7) turn = turn45;
          else if (diff === 2 || diff === 6) turn = turn90;
          else continue;
        }
        const nx = x + DIR_X[d]!;
        const ny = y + DIR_Y[d]!;
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const next = node + offset[d]!;
        if (visit[next] === closed) continue;
        const owner = tracks[next]!;
        if (owner !== 0 && owner !== net) continue;
        const nextRole = role[next]!;
        if (nextRole === startRole || nextRole === forbiddenRole) continue;
        if (nextRole === targetRole && (exits[next]! & (1 << (d ^ 4))) === 0) {
          continue;
        }
        const use = trackUse[next]!;
        if (use > 0 && hard) continue;
        let stepCost = (d & 1) === 0 ? 1 : SQRT2;
        const cover = planeNet[next]!;
        if (cover !== 0 && cover !== net) {
          if (covered === Infinity) continue;
          stepCost *= 1 + covered;
        }
        const opening = mask[next]!;
        if (opening !== 0 && opening !== net) stepCost *= 1 + maskCost;
        if (!hard) {
          stepCost *= 1 + history * trackHistory[next]!;
          if (use > 0) stepCost *= 1 + present * use;
        }
        if (nextRole === targetRole) stepCost += leads[next]!;
        const total = Math.fround(g + stepCost + turn);
        if (visit[next] === unsettled && cost[next]! <= total) continue;
        const ahead = heuristic(layer, nx, ny);
        if (ahead === Infinity) continue;
        visit[next] = unsettled;
        cost[next] = total;
        cameFrom[next] = d;
        this.open.push(total + ahead, next);
      }

      if (layerCount < 2 || from >= FROM_LAYER) continue;
      const viaOwner = vias[cell]!;
      if (viaOwner !== 0 && viaOwner !== net) continue;
      const use = viaUse[cell]!;
      if (use > 0 && hard) continue;
      let change = viaCost;
      if (!hard) {
        change *= 1 + history * viaHistory[cell]!;
        if (use > 0) change *= 1 + present * use;
      }
      let spaced = false;
      for (let other = 0; other < layerCount; other += 1) {
        if (other === layer) continue;
        const next = other * cells + cell;
        if (visit[next] === closed) continue;
        const owner = tracks[next]!;
        if (owner !== 0 && owner !== net) continue;
        const nextRole = role[next]!;
        if (nextRole === startRole || nextRole === forbiddenRole) continue;
        // A track wider than the via needs room of its own to go on from it.
        const landing = trackUse[next]!;
        if (landing > 0 && hard) continue;
        const lead = nextRole === targetRole ? leads[next]! : 0;
        const crowd = landing > 0 ? present * landing : 0;
        const total = Math.fround(g + change + crowd + lead);
        if (visit[next] === unsettled && cost[next]! <= total) continue;
        const ahead = heuristic(other, x, y);
        if (ahead === Infinity) continue;
        if (!spaced) {
          if (this.tooCloseToOwnVia(input, node, x, y, spacingSq)) break;
          spaced = true;
        }
        visit[next] = unsettled;
        cost[next] = total;
        cameFrom[next] = FROM_LAYER + layer;
        this.open.push(total + ahead, next);
      }
    }
    return null;
  }

  private *goalBlocks(): Iterable<number> {
    for (const node of this.targets) yield this.coarse.blockOf(node);
    for (const island of this.targetIslands) yield* this.islandBlocks[island]!;
  }

  /**
   * Every node that joins up with the given ones, routes in the way ignored
   * unless they are fixed for this search. Stops at `limit` nodes or at a node
   * the other end has; `shut` = it ran out of nodes before either.
   */
  flood(
    input: FloodInput,
    seeds: readonly number[],
    other: (node: number) => boolean,
    limit: number,
  ): { nodes: number[]; shut: boolean } {
    const { cells, width, height } = this.grid;
    const { net, field, trackLayers } = input;
    const { plane } = input.costs;
    const hard = input.costs.present === Infinity;
    const seen = this.floodSeen;
    this.floodRun += 1;
    const run = this.floodRun;
    const nodes: number[] = [];
    let met = false;
    const visit = (n: number): void => {
      if (seen[n] === run) return;
      const owner = field.tracks[n]!;
      if (owner !== 0 && owner !== net) return;
      if (hard && field.trackUse[n]! > 0) return;
      const cover = this.planeNet[n]!;
      if (cover !== 0 && cover !== net) {
        if (plane[Math.floor(n / cells)] === Infinity) return;
      }
      seen[n] = run;
      nodes.push(n);
      if (other(n)) met = true;
    };
    for (const seed of seeds) visit(seed);
    for (let i = 0; i < nodes.length; i += 1) {
      if (met || nodes.length >= limit) return { nodes, shut: false };
      const node = nodes[i]!;
      const layer = Math.floor(node / cells);
      const cell = node - layer * cells;
      const y = Math.floor(cell / width);
      const x = cell - y * width;
      if ((trackLayers & (1 << layer)) !== 0) {
        for (let d = 0; d < 8; d += 1) {
          const nx = x + DIR_X[d]!;
          const ny = y + DIR_Y[d]!;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          visit(node + DIR_X[d]! + DIR_Y[d]! * width);
        }
      }
      const owner = field.vias[cell]!;
      if (owner !== 0 && owner !== net) continue;
      if (hard && field.viaUse[cell]! > 0) continue;
      for (let l = 0; l < this.grid.layers.length; l += 1) {
        visit(l * cells + cell);
      }
    }
    return { nodes, shut: !met };
  }

  /**
   * After a failure: the end of the search that is shut in, and all it can get
   * to. Both ends grow in turns, so the smaller pocket sets the price.
   */
  shutIn(
    input: SearchInput,
    starts: readonly number[],
  ): { nodes: number[]; atGoal: boolean; other: number } | null {
    const isStart = (n: number): boolean =>
      this.role[n] === this.generation * 4 + START;
    const isGoal = (n: number): boolean => this.isTarget(n);
    // A zone is no spot to grow from; its own end is never the pocket.
    const goals = this.targetIslands.length === 0 ? [...this.targets] : null;
    const origins = starts.filter(isStart);
    const all = this.floodSeen.length;
    for (let limit = POCKET_NODES; ; limit *= 8) {
      const start = this.flood(input, origins, isGoal, limit);
      this.expansions += start.nodes.length;
      const goal = goals && this.flood(input, goals, isStart, limit);
      this.expansions += goal?.nodes.length ?? 0;
      if (
        goal?.shut &&
        !(start.shut && start.nodes.length <= goal.nodes.length)
      ) {
        return { nodes: goal.nodes, atGoal: true, other: origins[0] ?? -1 };
      }
      if (start.shut) {
        return { nodes: start.nodes, atGoal: false, other: goals?.[0] ?? -1 };
      }
      if (limit > all || this.shouldStop()) return null;
    }
  }

  /** The drills of one net need their distance too, also within this path. */
  private tooCloseToOwnVia(
    input: SearchInput,
    node: number,
    x: number,
    y: number,
    spacingSq: number,
  ): boolean {
    const { cells, width } = this.grid;
    for (const cell of input.ownVias) {
      const vy = Math.floor(cell / width);
      const dx = cell - vy * width - x;
      const dy = vy - y;
      if (dx * dx + dy * dy < spacingSq) return true;
    }
    let at = node;
    for (let walked = 0; walked < input.viaSpacing; ) {
      const from = this.cameFrom[at]!;
      if (from === FROM_START) return false;
      if (from >= FROM_LAYER) {
        const cell = at % cells;
        const vy = Math.floor(cell / width);
        const dx = cell - vy * width - x;
        const dy = vy - y;
        if (dx * dx + dy * dy < spacingSq) return true;
        at = (from - FROM_LAYER) * cells + cell;
        continue;
      }
      at -= DIR_X[from]! + DIR_Y[from]! * width;
      walked += 1;
    }
    return false;
  }

  private trace(end: number): FoundPath {
    const { cells, width } = this.grid;
    const nodes = [end];
    let at = end;
    for (;;) {
      const from = this.cameFrom[at]!;
      if (from === FROM_START) break;
      if (from >= FROM_LAYER) at = (from - FROM_LAYER) * cells + (at % cells);
      else at -= DIR_X[from]! + DIR_Y[from]! * width;
      nodes.push(at);
    }
    nodes.reverse();
    return { nodes, cost: this.cost[end]! };
  }
}
