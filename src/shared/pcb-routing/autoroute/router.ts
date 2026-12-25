import type { PcbCopperLayerId, PcbPointMm } from "../../../sdks/designer";
import { isInternalCopperLayer } from "../../drc/ipc2221-spacing";
import type { BoardState, CopperGroup } from "./board-state";
import { buildFields, type ProfileField } from "./fields";
import { directionOf, turnBetween, type RouteGrid } from "./grid";
import {
  collectTerminals,
  ALL_EXITS,
  nodePoint,
  squareTo,
  type TerminalSet,
} from "./net-terminals";
import type { ObstacleIndex } from "./obstacles";
import { necksOf, type PadNeck } from "./pad-necks";
import { widthOn, type RouteProfile, type RuleBook } from "./rules";
import { PathSearch, type SearchCosts, type SearchInput } from "./search";
import {
  cornerReach,
  makeShape,
  NM,
  rasterCapsule,
  rasterInterior,
  segmentSegmentSq,
  segmentWithin,
} from "./shape";

/** A straight piece of a route, in nm. */
export interface RouteSegment {
  layer: number;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  /** Absent = the full width of the route. */
  widthMm?: number;
}

/** What a route end is joined to: an existing group or another task's route. */
export interface RouteLink {
  group: number;
  task: number;
  /** Directions a track may leave the joined copper in. */
  exits: number;
  /** Index into the net's terminal anchors, or -1. */
  anchor: number;
  /** The narrower piece between the pad and this end. */
  neck: PadNeck | null;
}

/** Copper of one net at which a search may start or end. */
interface Access {
  node: number;
  /** Bit per direction in which a track may leave. */
  exits: number;
  side: number;
  /** What the way from the node to the copper costs, in steps. */
  lead: number;
  neck: PadNeck | null;
}

/** One found path, on the grid. Immutable once made. */
export interface GridRoute {
  nodes: readonly number[];
  segments: readonly RouteSegment[];
  viaCells: readonly number[];
  start: RouteLink;
  end: RouteLink;
  cost: number;
}

/** A point of the request, on the grid. */
export interface Waypoint {
  /** -1 = no layer lets the net's track through there. */
  cell: number;
  /** Position in the request, and the point as it was asked for, in nm. */
  index: number;
  x: number;
  y: number;
}

/** Why the last search of a task came to nothing. */
export interface ClosedEnd {
  /** Nodes the shut-in end can get to; empty when neither end is shut in. */
  nodes: number[];
  /** A node of the end it cannot get to. */
  other: number;
  /** The waypoint the failed leg was to reach. */
  waypointIndex?: number;
}

/** One join to make. Several tasks make one net a tree. */
export interface RouteTask {
  index: number;
  key: string;
  net: RoutedNet;
  /** Group indices of the net that this task was made for. */
  fromGroup: number;
  toGroup: number;
  directNm: number;
  waypoints: Waypoint[];
  route: GridRoute | null;
  /** No path exists even with all other new copper gone. */
  hopeless: boolean;
  /** May run through the inner planes of other nets. */
  crossesPlanes: boolean;
}

export interface RoutedNet {
  netId: string;
  /** 1-based owner value in the fields. */
  index: number;
  profile: RouteProfile;
  groups: readonly CopperGroup[];
  terminals: TerminalSet;
  /** Ways out of the pads that a track of full width cannot leave. */
  necks: PadNeck[];
  tasks: RouteTask[];
  /** 1-based island numbers per group. */
  islands: number[][];
}

export interface TaskPlan {
  /** Names the same join in every round of a run. */
  key: string;
  netId: string;
  fromGroup: number;
  toGroup: number;
  directMm: number;
  waypointsMm: readonly PcbPointMm[];
}

/** Copper of one net that is not on the board yet, or may leave it. */
export interface NewCopper {
  netId: string;
  /** Carries the sizes; its clearances are those of the net. */
  profile: RouteProfile;
  segments: readonly RouteSegment[];
  vias: ReadonlyArray<{ x: number; y: number }>;
}

export interface Stamp {
  tracks: Int32Array[];
  vias: Int32Array[];
  /** Necks of other nets that the copper lies too close to. */
  necks: PadNeck[];
}

export interface RouterCosts {
  viaMm: number;
  /** Extra cost per length on ground that another net's zone covers. */
  planeFactor: number;
  innerPlaneFactor: number;
  /** Whether tracks may cut into the inner planes of other nets. */
  innerPlanes: "open" | "last-resort" | "closed";
}

const TURN_45_MM = 0.12;
const TURN_90_MM = 0.6;
/** A detour of up to this many times the length keeps out of mask openings. */
const MASK_FACTOR = 2;
/** A pocket smaller than this around a pin means the pin itself is shut in. */
export const POCKET_MM2 = 4;

export class Router {
  readonly nets: RoutedNet[] = [];
  readonly tasks: RouteTask[] = [];
  readonly search: PathSearch;
  readonly fields: ProfileField[];
  ripUps = 0;

  private readonly stamps: Array<Stamp | null> = [];
  private readonly trackSeen: Uint32Array;
  private readonly cellSeen: Uint32Array;
  private seenRun = 0;
  private buffer = new Int32Array(1 << 16);
  private readonly islandGroup: Array<{ net: number; group: number }> = [
    { net: 0, group: -1 },
  ];

  constructor(
    readonly board: BoardState,
    readonly grid: RouteGrid,
    readonly rules: RuleBook,
    readonly index: ObstacleIndex,
    plans: readonly TaskPlan[],
    /** Grid layers tracks may run on; the rest is reached by vias only. */
    private readonly trackLayers: number,
    private readonly costs: RouterCosts,
    readonly shouldStop: () => boolean,
  ) {
    const netIds = [...new Set(plans.map((p) => p.netId))];
    const numberOf = new Map(netIds.map((id, i) => [id, i + 1]));
    this.fields = buildFields(
      board.ctx,
      grid,
      index,
      rules.profiles,
      board.layers,
      (netId) => numberOf.get(netId) ?? -1,
    );
    this.search = new PathSearch(grid, shouldStop);
    this.trackSeen = new Uint32Array(grid.cells * grid.layers.length);
    this.cellSeen = new Uint32Array(grid.cells);

    for (const netId of netIds) {
      const { groups } = board.copperOf(netId);
      const profile = rules.profileFor(netId, []);
      const field = this.fields[profile.index]!;
      const number = numberOf.get(netId)!;
      const net: RoutedNet = {
        netId,
        index: number,
        profile,
        groups,
        terminals: collectTerminals({
          grid,
          board,
          groups,
          passable: (node) => mayPass(field.tracks[node]!, number),
          stubIsClear: (layer, points) =>
            this.pathIsClear(profile, netId, layer, points),
        }),
        necks: [],
        tasks: [],
        islands: groups.map(() => []),
      };
      net.necks = this.necksFor(net);
      this.nets.push(net);
    }
    this.paintZones(numberOf);
    for (const plan of plans) {
      const net = this.nets[numberOf.get(plan.netId)! - 1]!;
      const task: RouteTask = {
        index: this.tasks.length,
        key: plan.key,
        net,
        fromGroup: plan.fromGroup,
        toGroup: plan.toGroup,
        directNm: plan.directMm * NM,
        waypoints: this.waypointsOn(net, plan.waypointsMm),
        route: null,
        hopeless: false,
        crossesPlanes: this.costs.innerPlanes === "open",
      };
      this.tasks.push(task);
      this.stamps.push(null);
      net.tasks.push(task);
    }
  }

  /** Necks for the pads that nothing but a narrower track can leave. */
  private necksFor(net: RoutedNet): PadNeck[] {
    const { grid, search, trackLayers } = this;
    const { profile, netId, terminals } = net;
    if (profile.leastWidthMm >= profile.widthMm) return [];
    const field = this.fields[profile.index]!;
    const pocket = Math.ceil(POCKET_MM2 / (grid.step / NM) ** 2);
    const costs = { present: 0, plane: grid.layers.map(() => 0) };
    const input = { net: net.index, field, trackLayers, costs };
    const known = new Map<number, boolean>();
    const leadsOut = (nodes: readonly number[]): boolean => {
      const before = known.get(nodes[0]!);
      if (before !== undefined) return before;
      const ground = search.flood(input, nodes, () => false, pocket);
      for (const n of ground.nodes) known.set(n, !ground.shut);
      return !ground.shut;
    };
    return net.groups.flatMap((group, g) => {
      const own = terminals.nodes.filter((_, i) => terminals.groups[i] === g);
      if (group.islands.length > 0) return [];
      if (own.length > 0 && leadsOut([...own])) return [];
      return group.pads.flatMap((pad) =>
        pad.layers.flatMap((copperLayer) => {
          const layer = grid.layers.indexOf(copperLayer);
          if (layer < 0 || (trackLayers & (1 << layer)) === 0) return [];
          const necks = (offMasks: boolean): PadNeck[] =>
            necksOf({
              ctx: this.board.ctx,
              grid,
              profile: { ...profile, widthMm: widthOn(profile, copperLayer) },
              netId,
              pad,
              group: g,
              layer,
              passable: (node) =>
                mayPass(field.tracks[node]!, net.index) &&
                (!offMasks || mayPass(field.mask[node]!, net.index)),
              leadsOut: (node) => leadsOut([node]),
              widestOn: (points) => this.widestOn(net, layer, points, offMasks),
            });
          // Out of the mask openings of the pads beside it, if there is such a way.
          const best = necks(true);
          return best.length > 0 ? best : necks(false);
        }),
      );
    });
  }

  /** Widest track, in steps of 0.01 mm, that fits on this line; 0 = none. */
  private widestOn(
    { profile, netId }: RoutedNet,
    layer: number,
    points: ReadonlyArray<{ x: number; y: number }>,
    offMasks: boolean,
  ): number {
    const fits = (widthMm: number): boolean =>
      this.pathIsClear(profile, netId, layer, points, offMasks, widthMm);
    const copperLayer = this.grid.layers[layer]!;
    const full = widthOn(profile, copperLayer);
    let low = Math.ceil((profile.minimumsMm.get(copperLayer) ?? profile.leastWidthMm) * 100 - 1e-6);
    let high = Math.ceil(full * 100 - 1e-6);
    if (low >= high || !fits(low / 100)) return 0;
    if (fits(full)) return full;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (fits(middle / 100)) low = middle;
      else high = middle;
    }
    return low / 100;
  }

  /** The nearest passable cell to each point; one stop per cell in a row. */
  private waypointsOn(
    net: RoutedNet,
    pointsMm: readonly PcbPointMm[],
  ): Waypoint[] {
    const { grid } = this;
    const { tracks } = this.fields[net.profile.index]!;
    const out: Waypoint[] = [];
    pointsMm.forEach((p, index) => {
      const px = (p.x * NM - grid.originX) / grid.step;
      const py = (p.y * NM - grid.originY) / grid.step;
      let cell = -1;
      let nearest = Infinity;
      for (let y = Math.round(py) - 1; y <= Math.round(py) + 1; y += 1) {
        for (let x = Math.round(px) - 1; x <= Math.round(px) + 1; x += 1) {
          if (x < 0 || y < 0 || x >= grid.width || y >= grid.height) continue;
          const c = y * grid.width + x;
          const d = Math.hypot(x - px, y - py);
          if (d >= nearest) continue;
          const open = grid.layers.some((_, l) => {
            const owner = tracks[l * grid.cells + c]!;
            return (
              (this.trackLayers & (1 << l)) !== 0 && mayPass(owner, net.index)
            );
          });
          if (!open) continue;
          nearest = d;
          cell = c;
        }
      }
      if (cell < 0 || cell !== out[out.length - 1]?.cell) {
        out.push({ cell, index, x: p.x * NM, y: p.y * NM });
      }
    });
    return out;
  }

  private paintZones(numberOf: ReadonlyMap<string, number>): void {
    const { grid, board, search } = this;
    // Where two overlap, the one that is filled first has the ground.
    for (const zone of [...board.ctx.copperZones].reverse()) {
      const l = grid.layers.indexOf(zone.layer);
      if (l < 0 || zone.netId === null) continue;
      const owner = numberOf.get(zone.netId) ?? -1;
      const base = l * grid.cells;
      const paint = (from: number, to: number): void => {
        search.planeNet.fill(owner, base + from, base + to + 1);
      };
      if (zone.region.kind === "board") paint(0, grid.cells - 1);
      else {
        const rings = [zone.region.pointsMm, ...(zone.region.holesMm ?? [])];
        rasterInterior(
          grid,
          rings.map((r) => makeShape(r, 0, true)),
          paint,
        );
      }
    }
    for (const net of this.nets) {
      net.groups.forEach((group, g) => {
        for (const island of group.islands) {
          const l = grid.layers.indexOf(island.layer);
          if (l < 0) continue;
          const number = this.islandGroup.length;
          this.islandGroup.push({ net: net.index, group: g });
          net.islands[g]!.push(number);
          const base = l * grid.cells;
          rasterInterior(
            grid,
            island.rings.map((r) => makeShape(r, 0, true)),
            (from, to) =>
              search.islandAt.fill(number, base + from, base + to + 1),
          );
        }
      });
    }
    search.setIslandCount(this.islandGroup.length);
  }

  // ── exact geometry ────────────────────────────────────────────────────────

  /**
   * True when no fixed obstacle is too close to this polyline and, if
   * `offMasks`, it does not show in the mask opening of another net's pad.
   */
  pathIsClear(
    profile: RouteProfile,
    netId: string,
    layer: number,
    points: ReadonlyArray<{ x: number; y: number }>,
    offMasks = false,
    widthMm = widthOn(profile, this.grid.layers[layer]!),
  ): boolean {
    const spare = ((profile.widthMm - widthMm) / 2) * NM;
    const bit = 1 << this.board.layers.indexOf(this.grid.layers[layer]!);
    const tracks = this.index.reach("track", profile.index);
    const masks = this.index.reach("mask", profile.index);
    const { obstacles } = this.index;
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1]!;
      const b = points[i]!;
      let hit = false;
      this.index.near("track", profile.index, a.x, a.y, b.x, b.y, (n) => {
        const o = obstacles[n]!;
        const reach = offMasks ? Math.max(tracks[n]!, masks[n]!) : tracks[n]!;
        if (reach === 0 || (o.layerMask & bit) === 0) return false;
        if (o.passNetId === netId) return false;
        hit = segmentWithin(o.shape, reach - spare, a.x, a.y, b.x, b.y);
        return hit;
      });
      if (hit) return false;
    }
    return true;
  }

  /** How much of this polyline shows in mask openings: sampled, in steps. */
  shownInMask(
    profile: RouteProfile,
    netId: string,
    layer: number,
    points: ReadonlyArray<{ x: number; y: number }>,
  ): number {
    const bit = 1 << this.board.layers.indexOf(this.grid.layers[layer]!);
    const reach = this.index.reach("mask", profile.index);
    const { obstacles } = this.index;
    let shown = 0;
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1]!;
      const b = points[i]!;
      const open: number[] = [];
      this.index.near("track", profile.index, a.x, a.y, b.x, b.y, (n) => {
        const o = obstacles[n]!;
        if (reach[n] === 0 || (o.layerMask & bit) === 0) return false;
        if (o.passNetId === netId) return false;
        if (segmentWithin(o.shape, reach[n]!, a.x, a.y, b.x, b.y)) open.push(n);
        return false;
      });
      if (open.length === 0) continue;
      const steps = Math.ceil(
        Math.hypot(b.x - a.x, b.y - a.y) / this.grid.step,
      );
      for (let k = 0; k < steps; k += 1) {
        const t = (k + 0.5) / steps;
        const x = a.x + t * (b.x - a.x);
        const y = a.y + t * (b.y - a.y);
        if (
          open.some((n) =>
            segmentWithin(obstacles[n]!.shape, reach[n]!, x, y, x, y),
          )
        ) {
          shown += 1;
        }
      }
    }
    return shown;
  }

  private readonly pairMemo = new Map<string, number>();

  /** Copper clearance between two new items of two nets, in nm. */
  private pairClearance(
    kind: "traceToTrace" | "traceToVia" | "viaToVia",
    layer: PcbCopperLayerId,
    a: RouteProfile,
    b: RouteProfile,
    s: RouteSegment,
  ): number {
    const key = `${kind}|${layer}|${a.index}|${b.index}`;
    let nm = this.pairMemo.get(key);
    if (nm === undefined) {
      nm = this.rules.clearance(kind, layer, a.netId, b.netId, null);
      this.pairMemo.set(key, nm);
    }
    const { resolver } = this.board.ctx;
    if (!resolver.hasAreaRules) return nm;
    const halo = this.board.ctx.maxClearanceBoundMm + a.widthMm + b.widthMm;
    const box = {
      minX: Math.min(s.ax, s.bx) / NM - halo,
      minY: Math.min(s.ay, s.by) / NM - halo,
      maxX: Math.max(s.ax, s.bx) / NM + halo,
      maxY: Math.max(s.ay, s.by) / NM + halo,
    };
    if (!resolver.boundsMeetAnyArea(box)) return nm;
    const from = { x: s.ax / NM, y: s.ay / NM };
    const to = { x: s.bx / NM, y: s.by / NM };
    for (const part of this.rules.splitAtAreas(from, to)) {
      const mid = {
        x: (part.a.x + part.b.x) / 2,
        y: (part.a.y + part.b.y) / 2,
      };
      nm = Math.max(
        nm,
        this.rules.clearance(kind, layer, a.netId, b.netId, mid),
      );
    }
    return nm;
  }

  /** Centre-to-centre distance two vias keep, in nm. */
  private viaPairReach(
    a: RouteProfile,
    b: RouteProfile,
    sameNet: boolean,
    s: RouteSegment,
  ): number {
    const drill =
      ((a.viaDrillMm + b.viaDrillMm) / 2) * NM +
      this.rules.holeToHole(a.netId, {
        netId: b.netId,
        isVia: true,
        atMm: { x: s.ax / NM, y: s.ay / NM },
      });
    if (sameNet) return drill;
    let copper = 0;
    for (const layer of this.board.layers) {
      copper = Math.max(copper, this.pairClearance("viaToVia", layer, a, b, s));
    }
    return Math.max(
      drill,
      ((a.viaDiameterMm + b.viaDiameterMm) / 2) * NM + copper,
    );
  }

  /** Where two pieces of copper of different nets are too close, if they are. */
  conflictPoint(
    a: NewCopper,
    b: NewCopper,
  ): { x: number; y: number; layer: number } | null {
    if (a.netId === b.netId) return null;
    const pa = a.profile;
    const pb = b.profile;
    const near = (s: RouteSegment, t: RouteSegment, reach: number): boolean =>
      segmentSegmentSq(s.ax, s.ay, s.bx, s.by, t.ax, t.ay, t.bx, t.by) <
      (reach - 0.4) * (reach - 0.4);
    const layers = this.grid.layers;
    const spot = (s: RouteSegment) => ({ x: s.ax, y: s.ay, layer: s.layer });
    const width = (s: RouteSegment, p: RouteProfile) => s.widthMm ?? widthOn(p, layers[s.layer]!);
    for (const s of a.segments) {
      for (const t of b.segments) {
        if (s.layer !== t.layer) continue;
        const reach =
          ((width(s, pa) + width(t, pb)) / 2) * NM +
          this.pairClearance("traceToTrace", layers[s.layer]!, pa, pb, s);
        if (near(s, t, reach)) return spot(s);
      }
      for (const v of b.vias) {
        const t = { layer: s.layer, ax: v.x, ay: v.y, bx: v.x, by: v.y };
        const reach =
          ((width(s, pa) + pb.viaDiameterMm) / 2) * NM +
          this.pairClearance("traceToVia", layers[s.layer]!, pa, pb, t);
        if (near(s, t, reach)) return spot(t);
      }
    }
    for (const v of a.vias) {
      const s = { layer: 0, ax: v.x, ay: v.y, bx: v.x, by: v.y };
      for (const t of b.segments) {
        const reach =
          ((pa.viaDiameterMm + width(t, pb)) / 2) * NM +
          this.pairClearance("traceToVia", layers[t.layer]!, pa, pb, s);
        if (near(s, t, reach)) return spot(s);
      }
      for (const w of b.vias) {
        const t = { layer: 0, ax: w.x, ay: w.y, bx: w.x, by: w.y };
        if (near(s, t, this.viaPairReach(pa, pb, false, s))) return spot(s);
      }
    }
    return null;
  }

  /** The net's existing tracks, as segments on the grid's layers. */
  boardTracks(net: RoutedNet): RouteSegment[] {
    const known = this.boardTrackMemo.get(net);
    if (known) return known;
    const out: RouteSegment[] = [];
    for (const t of this.board.ctx.traces) {
      const layer = this.grid.layers.indexOf(t.layer);
      if (t.netId !== net.netId || layer < 0) continue;
      for (let i = 1; i < t.pointsMm.length; i += 1) {
        const a = t.pointsMm[i - 1]!;
        const b = t.pointsMm[i]!;
        out.push({
          layer,
          ax: a.x * NM,
          ay: a.y * NM,
          bx: b.x * NM,
          by: b.y * NM,
        });
      }
    }
    this.boardTrackMemo.set(net, out);
    return out;
  }

  private readonly boardTrackMemo = new Map<RoutedNet, RouteSegment[]>();

  // ── occupancy ─────────────────────────────────────────────────────────────

  private collect(
    seen: Uint32Array,
    base: number,
    size: { n: number },
  ): (from: number, to: number) => void {
    const run = this.seenRun;
    return (from, to) => {
      for (let n = base + from; n <= base + to; n += 1) {
        if (seen[n] === run) continue;
        seen[n] = run;
        if (size.n === this.buffer.length) {
          const next = new Int32Array(this.buffer.length * 2);
          next.set(this.buffer);
          this.buffer = next;
        }
        this.buffer[size.n] = n;
        size.n += 1;
      }
    };
  }

  /** The nodes and necks that other nets lose to this copper. */
  private stampOf(copper: NewCopper): Stamp {
    const { grid, rules } = this;
    const own = copper.profile;
    const stamp: Stamp = { tracks: [], vias: [], necks: [] };
    for (const { netId, profile, necks } of this.nets) {
      for (const neck of necks) {
        const piece = { netId, profile, segments: neck.segments, vias: [] };
        if (this.conflictPoint(piece, copper)) stamp.necks.push(neck);
      }
    }
    const capsule = (
      s: RouteSegment,
      reach: number,
      visit: (from: number, to: number) => void,
    ): void => {
      const corner = cornerReach(grid, reach);
      rasterCapsule(grid, s.ax, s.ay, s.ax, s.ay, corner, visit);
      if (s.ax === s.bx && s.ay === s.by) return;
      rasterCapsule(grid, s.bx, s.by, s.bx, s.by, corner, visit);
      rasterCapsule(grid, s.ax, s.ay, s.bx, s.by, reach, visit);
    };
    const vias = copper.vias.map((p) => ({
      layer: 0,
      ax: p.x,
      ay: p.y,
      bx: p.x,
      by: p.y,
    }));
    for (const other of rules.profiles) {
      this.seenRun += 1;
      const size = { n: 0 };
      for (const s of copper.segments) {
        const clearance = this.pairClearance(
          "traceToTrace",
          grid.layers[s.layer]!,
          own,
          other,
          s,
        );
        capsule(
          s,
          (((s.widthMm ?? widthOn(own, grid.layers[s.layer]!)) + widthOn(other, grid.layers[s.layer]!)) / 2) * NM + clearance,
          this.collect(this.trackSeen, s.layer * grid.cells, size),
        );
      }
      for (const v of vias) {
        for (let l = 0; l < grid.layers.length; l += 1) {
          const clearance = this.pairClearance(
            "traceToVia",
            grid.layers[l]!,
            own,
            other,
            v,
          );
          capsule(
            v,
            ((own.viaDiameterMm + widthOn(other, grid.layers[l]!)) / 2) * NM + clearance,
            this.collect(this.trackSeen, l * grid.cells, size),
          );
        }
      }
      stamp.tracks.push(this.buffer.slice(0, size.n));

      size.n = 0;
      const visit = this.collect(this.cellSeen, 0, size);
      for (const s of copper.segments) {
        const clearance = this.pairClearance(
          "traceToVia",
          grid.layers[s.layer]!,
          own,
          other,
          s,
        );
        capsule(
          s,
          (((s.widthMm ?? widthOn(own, grid.layers[s.layer]!)) + other.viaDiameterMm) / 2) * NM +
            clearance,
          visit,
        );
      }
      for (const v of vias) {
        capsule(v, this.viaPairReach(own, other, false, v), visit);
      }
      stamp.vias.push(this.buffer.slice(0, size.n));
    }
    return stamp;
  }

  private applyStamp(stamp: Stamp, delta: 1 | -1): void {
    this.fields.forEach((field, p) => {
      const tracks = stamp.tracks[p]!;
      const vias = stamp.vias[p]!;
      for (let i = 0; i < tracks.length; i += 1) {
        field.trackUse[tracks[i]!]! += delta;
      }
      for (let i = 0; i < vias.length; i += 1) field.viaUse[vias[i]!]! += delta;
    });
    for (const neck of stamp.necks) neck.use += delta;
  }

  copperOf(net: RoutedNet, route: GridRoute): NewCopper {
    return {
      netId: net.netId,
      profile: net.profile,
      segments: [
        ...(route.start.neck?.segments ?? []),
        ...route.segments,
        ...(route.end.neck?.segments ?? []),
      ],
      vias: route.viaCells.map((cell) => nodePoint(this.grid, cell)),
    };
  }

  /** Marks copper that a route may cross at the price of removing it. */
  addSoftCopper(copper: NewCopper): void {
    this.applyStamp(this.stampOf(copper), 1);
  }

  setRoute(task: RouteTask, route: GridRoute | null): void {
    const old = this.stamps[task.index];
    if (old) this.applyStamp(old, -1);
    this.stamps[task.index] = null;
    task.route = route;
    if (!route || route.nodes.length === 0) return;
    const stamp = this.stampOf(this.copperOf(task.net, route));
    this.stamps[task.index] = stamp;
    this.applyStamp(stamp, 1);
  }

  /** Runs `work` with the net's own copper out of the occupancy counts. */
  private withoutOwn<T>(net: RoutedNet, work: () => T): T {
    const own = net.tasks.flatMap((t) => this.stamps[t.index] ?? []);
    for (const stamp of own) this.applyStamp(stamp, -1);
    try {
      return work();
    } finally {
      for (const stamp of own) this.applyStamp(stamp, 1);
    }
  }

  /** Nodes of the task's route that are too close to another route. */
  sharedNodes(task: RouteTask): { tracks: number[]; vias: number[] } {
    const out = { tracks: [] as number[], vias: [] as number[] };
    const { route, net } = task;
    if (!route) return out;
    const field = this.fields[net.profile.index]!;
    this.withoutOwn(net, () => {
      for (const n of route.nodes)
        if (field.trackUse[n]! > 0) out.tracks.push(n);
      for (const c of route.viaCells)
        if (field.viaUse[c]! > 0) out.vias.push(c);
    });
    for (const { neck } of [route.start, route.end]) {
      if (neck && neck.use > 0) out.tracks.push(neck.gate);
    }
    return out;
  }

  // ── net topology ──────────────────────────────────────────────────────────

  /** Routes that would hang in the air if this task's route went. */
  dependants(task: RouteTask): RouteTask[] {
    const out = [task];
    for (let i = 0; i < out.length; i += 1) {
      for (const other of task.net.tasks) {
        const route = other.route;
        if (!route || out.includes(other)) continue;
        if (
          route.start.task === out[i]!.index ||
          route.end.task === out[i]!.index
        ) {
          out.push(other);
        }
      }
    }
    return out;
  }

  /** Union-find over the net's groups (first) and its tasks' routes. */
  private joined(net: RoutedNet): (group: number, task: number) => number {
    const groupCount = net.groups.length;
    const slotOf = new Map(net.tasks.map((t, i) => [t.index, groupCount + i]));
    const parent = Array.from(
      { length: groupCount + net.tasks.length },
      (_, i) => i,
    );
    const find = (i: number): number => {
      let root = i;
      while (parent[root] !== root) root = parent[root]!;
      return root;
    };
    const slot = (link: RouteLink): number =>
      link.task >= 0 ? slotOf.get(link.task)! : link.group;
    net.tasks.forEach((t, i) => {
      if (!t.route || t.route.nodes.length === 0) return;
      for (const link of [t.route.start, t.route.end]) {
        parent[find(groupCount + i)] = find(slot(link));
      }
    });
    return (group, task) => find(task >= 0 ? slotOf.get(task)! : group);
  }

  /** Routes taken over from an earlier round and not touched since. */
  readonly adopted = new Set<GridRoute>();

  /**
   * Takes over the routes of an earlier round. A net without a zone is the same
   * in both; a zone net's route is kept while its ends still lie on the two
   * sides it has to join, and no route where a zone has reserved the ground
   * since. Nets that joined the run since can have changed the grid, and then
   * every route is searched anew.
   */
  adopt(earlier: Router): void {
    const { grid } = this;
    const was = earlier.grid;
    if (
      was.step !== grid.step ||
      was.cells !== grid.cells ||
      was.width !== grid.width ||
      was.layers.join() !== grid.layers.join()
    ) {
      return;
    }
    const byKey = new Map(this.tasks.map((t) => [t.key, t]));
    const sameNeck = (net: RoutedNet, { neck }: RouteLink): PadNeck | null =>
      net.necks.find(
        (n) =>
          neck !== null &&
          n.gate === neck.gate &&
          n.pad.key === neck.pad.key &&
          n.widthMm === neck.widthMm,
      ) ?? null;
    const moved = (net: RoutedNet, link: RouteLink): RouteLink => ({
      ...link,
      neck: sameNeck(net, link),
      task:
        link.task < 0
          ? -1
          : (byKey.get(earlier.tasks[link.task]!.key)?.index ?? -1),
    });
    const gone = new Set<number>();
    for (let before = -1; before !== gone.size; ) {
      before = gone.size;
      for (const { index, key, route } of earlier.tasks) {
        const task = byKey.get(key);
        if (
          !task ||
          !route ||
          !this.mayLie(task.net, route) ||
          [route.start, route.end].some(
            (link) => link.neck !== null && !sameNeck(task.net, link),
          ) ||
          gone.has(route.start.task) ||
          gone.has(route.end.task)
        ) {
          gone.add(index);
        }
      }
    }
    for (const old of earlier.tasks) {
      const task = byKey.get(old.key);
      if (task) task.crossesPlanes = old.crossesPlanes;
      if (!task || !old.route || gone.has(old.index)) continue;
      if (task.net.islands.every((list) => list.length === 0)) {
        const start = moved(task.net, old.route.start);
        const end = moved(task.net, old.route.end);
        this.setRoute(task, { ...old.route, start, end });
        continue;
      }
      if (old.route.start.task >= 0 || old.route.end.task >= 0) continue;
      const route = this.rejoined(task, old.route);
      if (route) this.setRoute(task, route);
    }
    for (const { route } of this.tasks) if (route) this.adopted.add(route);
    this.search.trackHistory.set(earlier.search.trackHistory);
    this.search.viaHistory.set(earlier.search.viaHistory);
  }

  private mayLie(net: RoutedNet, route: GridRoute): boolean {
    const { tracks, vias } = this.fields[net.profile.index]!;
    return (
      route.nodes.every((n) => mayPass(tracks[n]!, net.index)) &&
      route.viaCells.every((c) => mayPass(vias[c]!, net.index))
    );
  }

  private rejoined(task: RouteTask, old: GridRoute): GridRoute | null {
    const { net } = task;
    const { nodes } = old;
    if (nodes.length === 0) return null;
    const find = this.joined(net);
    const sides = [task.fromGroup, task.toGroup].map((g) => find(g, -1));
    for (const [a, b] of [sides, [...sides].reverse()]) {
      const last = nodes[nodes.length - 1]!;
      const start = this.linkAt(net, find, nodes[0]!, a!, Infinity);
      const end = this.linkAt(net, find, last, b!, Infinity);
      if (start.group < 0 || end.group < 0) continue;
      if (find(start.group, -1) !== a || find(end.group, -1) !== b) continue;
      return { ...old, start, end };
    }
    return null;
  }

  // ── one route ─────────────────────────────────────────────────────────────

  /**
   * Finds and places the route of a task that has none. `present` = cost of
   * sharing a node with another route; Infinity routes legally or not at all.
   */
  routeTask(task: RouteTask, present: number): boolean {
    const route = this.findRoute(task, present);
    if (route) this.setRoute(task, route);
    return route !== null;
  }

  private findRoute(task: RouteTask, present: number): GridRoute | null {
    const { net } = task;
    const find = this.joined(net);
    let sideA = find(task.fromGroup, -1);
    let sideB = find(task.toGroup, -1);
    if (sideA === sideB) {
      // An earlier branch already joined these two: make the join that the
      // net still misses, or none.
      const other = net.tasks.find(
        (t) => !t.hopeless && find(t.fromGroup, -1) !== find(t.toGroup, -1),
      );
      if (!other) {
        const link = (group: number): RouteLink => ({
          group,
          task: -1,
          exits: ALL_EXITS,
          anchor: -1,
          neck: null,
        });
        return {
          nodes: [],
          segments: [],
          viaCells: [],
          start: link(task.fromGroup),
          end: link(task.toGroup),
          cost: 0,
        };
      }
      sideA = find(other.fromGroup, -1);
      sideB = find(other.toGroup, -1);
    }
    return this.withoutOwn(net, () =>
      this.searchBetween(task, find, sideA, sideB, present),
    );
  }

  /**
   * For a join without a path even through all other new copper: which of its
   * legs fails, and what the end that is shut in can get to. Null when there is
   * a path after all, or the time is up.
   */
  explain(task: RouteTask): ClosedEnd | null {
    this.closedEnd = { nodes: [], other: -1 };
    const found = this.findRoute(task, 0);
    const { closedEnd } = this;
    this.closedEnd = null;
    return found || this.search.aborted ? null : closedEnd;
  }

  private closedEnd: ClosedEnd | null = null;

  private searchBetween(
    task: RouteTask,
    find: (group: number, task: number) => number,
    sideA: number,
    sideB: number,
    present: number,
  ): GridRoute | null {
    const { net } = task;
    // A zone is found from outside it; between two plain sides, the smaller
    // one is the better target because the estimate then points at a spot.
    const a = this.boxOf(net, find, sideA);
    const b = this.boxOf(net, find, sideB);
    const swap = a.zone !== b.zone ? a.zone : a.size < b.size;
    const from = swap ? sideB : sideA;
    const to = swap ? sideA : sideB;
    const goal = swap ? a : b;
    const waypoints = swap
      ? [...task.waypoints].reverse()
      : [...task.waypoints];
    // A stop on the copper of either end is made by starting or ending there,
    // and that copper cannot be crossed to one.
    const cells = [new Set<number>(), new Set<number>()] as const;
    if (waypoints.length > 0) {
      this.eachAccess(net, find, present, ({ node, side, neck }) => {
        if (neck) return;
        if (side === from) cells[0].add(node % this.grid.cells);
        else if (side === to) cells[1].add(node % this.grid.cells);
      });
    }
    while (waypoints[0] && cells[0].has(waypoints[0].cell)) waypoints.shift();
    while (cells[1].has(waypoints[waypoints.length - 1]?.cell ?? -1)) {
      waypoints.pop();
    }

    const found = this.runLegs(task, find, from, to, goal, waypoints, present);
    if (!found) return null;
    const { nodes, cost } = found;
    return {
      nodes,
      ...this.copperAlong(nodes),
      start: this.linkAt(net, find, nodes[0]!, from, present),
      end: this.linkAt(net, find, nodes[nodes.length - 1]!, to, present),
      cost,
    };
  }

  /** This join has not had the way through the inner planes yet. */
  mayOpenPlanes(task: RouteTask): boolean {
    return this.costs.innerPlanes === "last-resort" && !task.crossesPlanes;
  }

  /**
   * Lets a join that found no other way run through the inner planes, or stops
   * that again. False when it may not, or when nothing changes.
   */
  allowPlanes(task: RouteTask, allowed: boolean): boolean {
    if (this.costs.innerPlanes !== "last-resort") return false;
    if (task.crossesPlanes === allowed) return false;
    task.crossesPlanes = allowed;
    return true;
  }

  /** Inner planes cost no more than outer pours while this runs. */
  withCheapPlanes<T>(run: () => T): T {
    const { innerPlaneFactor, planeFactor } = this.costs;
    this.costs.innerPlaneFactor = planeFactor;
    try {
      return run();
    } finally {
      this.costs.innerPlaneFactor = innerPlaneFactor;
    }
  }

  private runLegs(
    task: RouteTask,
    find: (group: number, task: number) => number,
    from: number,
    to: number,
    goal: Box,
    waypoints: readonly Waypoint[],
    present: number,
  ): { nodes: number[]; cost: number } | null {
    const { grid, search } = this;
    const { net } = task;
    const field = this.fields[net.profile.index]!;
    const inner = task.crossesPlanes ? this.costs.innerPlaneFactor : Infinity;
    const costs: SearchCosts = {
      via: (this.costs.viaMm * NM) / grid.step,
      turn45: (TURN_45_MM * NM) / grid.step,
      turn90: (TURN_90_MM * NM) / grid.step,
      plane: grid.layers.map((layer) =>
        isInternalCopperLayer(layer) ? inner : this.costs.planeFactor,
      ),
      mask: MASK_FACTOR - 1,
      present,
      history: 1,
    };
    const ownVias = net.tasks.flatMap((t) => [...(t.route?.viaCells ?? [])]);
    const spot = { layer: 0, ax: 0, ay: 0, bx: 0, by: 0 };
    const viaSpacing =
      this.viaPairReach(net.profile, net.profile, true, spot) / grid.step;
    const path: number[] = [];
    let cost = 0;
    for (let leg = 0; leg <= waypoints.length; leg += 1) {
      const last = leg === waypoints.length;
      const stop = waypoints[last ? leg - 1 : leg];
      if (stop && this.closedEnd) this.closedEnd.waypointIndex = stop.index;
      if (stop?.cell === -1) return null;
      search.begin();
      const starts: number[] = [];
      this.eachAccess(
        net,
        find,
        present,
        ({ node, exits, side, lead, neck }) => {
          if (last && side === to) search.addTarget(node, exits, lead);
          // The end of a neck is open ground, and no copper of the net.
          else if (!neck && (side !== from || leg > 0)) search.forbid(node);
        },
      );
      let startDirection = -1;
      if (leg === 0) {
        this.eachAccess(net, find, present, ({ node, exits, side, lead }) => {
          if (side !== from) return;
          search.addStart(node, exits, lead);
          starts.push(node);
        });
        this.addIslands(net, find, from, starts);
      } else {
        for (const node of path) search.forbid(node);
        const node = path[path.length - 1]!;
        const before = path[path.length - 2];
        if (before !== undefined) {
          const p = nodePoint(grid, before);
          const q = nodePoint(grid, node);
          startDirection = directionOf(q.x - p.x, q.y - p.y);
        }
        search.addStart(node, ALL_EXITS, 0);
        starts.push(node);
      }
      let box: Box = goal;
      let goalLayers = goal.layers;
      if (!last) {
        const { cell } = stop!;
        const y = Math.floor(cell / grid.width);
        const x = cell - y * grid.width;
        box = { ...goal, x0: x, y0: y, x1: x, y1: y, zone: false };
        goalLayers = this.trackLayers;
        for (let l = 0; l < grid.layers.length; l += 1) {
          if ((this.trackLayers & (1 << l)) !== 0) {
            search.addTarget(l * grid.cells + cell, ALL_EXITS, 0);
          }
        }
      } else {
        net.islands.forEach((islands, g) => {
          if (find(g, -1) !== to) return;
          for (const island of islands) search.addTargetIsland(island);
        });
      }
      const input: SearchInput = {
        net: net.index,
        field,
        costs,
        viaSpacing,
        ownVias: [
          ...ownVias,
          ...path
            .filter((n, i) => isLayerChange(grid, path[i - 1], n))
            .map((n) => n % grid.cells),
        ],
        goal: box.zone ? null : box,
        goalLayers,
        trackLayers: this.trackLayers,
        startDirection,
      };
      const found = search.run(input, starts);
      if (!found) {
        if (this.closedEnd && !search.aborted) {
          const shut = search.shutIn(input, starts);
          if (shut) Object.assign(this.closedEnd, shut);
        }
        return null;
      }
      cost += found.cost;
      path.push(...(leg === 0 ? found.nodes : found.nodes.slice(1)));
    }
    return { nodes: path, cost };
  }

  /** Nodes of a zone the search starts in; only when both sides are zones. */
  private addIslands(
    net: RoutedNet,
    find: (group: number, task: number) => number,
    side: number,
    starts: number[],
  ): void {
    const islands = new Set(
      net.islands.flatMap((list, g) => (find(g, -1) === side ? list : [])),
    );
    if (islands.size === 0) return;
    const { islandAt } = this.search;
    const field = this.fields[net.profile.index]!.tracks;
    for (let n = 0; n < islandAt.length; n += 1) {
      if (islandAt[n] === 0 || !islands.has(islandAt[n]!)) continue;
      if (!mayPass(field[n]!, net.index)) continue;
      this.search.addStart(n, ALL_EXITS, 0);
      starts.push(n);
    }
  }

  /** `present` as in `routeTask`: it decides what a contested neck costs. */
  private eachAccess(
    net: RoutedNet,
    find: (group: number, task: number) => number,
    present: number,
    visit: (access: Access) => void,
  ): void {
    const { terminals } = net;
    const sides = net.groups.map((_, g) => find(g, -1));
    for (let i = 0; i < terminals.nodes.length; i += 1) {
      visit({
        node: terminals.nodes[i]!,
        exits: terminals.exits[i]!,
        side: sides[terminals.groups[i]!]!,
        lead: terminals.leads[i]!,
        neck: null,
      });
    }
    for (const neck of net.necks) {
      const lead = this.neckCost(net, neck, present);
      if (lead === Infinity) continue;
      const { gate: node, exits, group } = neck;
      visit({ node, exits, side: sides[group]!, lead, neck });
    }
    const { cells } = this.grid;
    for (const task of net.tasks) {
      const { route } = task;
      if (!route || route.nodes.length === 0) continue;
      const side = find(-1, task.index);
      const { nodes } = route;
      const branches = this.branchExits(net, route);
      for (let i = 1; i < nodes.length - 1; i += 1) {
        const [node, exits] = [nodes[i]!, branches[i]!];
        visit({ node, exits, side, lead: 0, neck: null });
      }
      for (const cell of route.viaCells) {
        for (let l = 0; l < this.grid.layers.length; l += 1) {
          const node = l * cells + cell;
          visit({ node, exits: ALL_EXITS, side, lead: 0, neck: null });
        }
      }
    }
  }

  /** In steps; Infinity where the neck cannot be had. */
  private neckCost(net: RoutedNet, neck: PadNeck, present: number): number {
    const heading = (n: PadNeck): number => {
      const [a, b] = n.points;
      return directionOf(b!.x - a!.x, b!.y - a!.y);
    };
    // Two necks of one pad may not run on top of each other.
    for (const { route } of net.tasks) {
      for (const own of [route?.start.neck, route?.end.neck]) {
        if (own?.pad !== neck.pad) continue;
        if (turnBetween(heading(own), heading(neck)) < 2) return Infinity;
      }
    }
    const { trackUse } = this.fields[net.profile.index]!;
    const use = neck.use + trackUse[neck.gate]!;
    if (present === Infinity) return use > 0 ? Infinity : neck.cost;
    const history = this.search.trackHistory[neck.gate]!;
    return neck.cost * (1 + history) * (1 + present * use);
  }

  private readonly branchMemo = new WeakMap<GridRoute, Uint8Array>();

  /**
   * Per node of a route, the directions a branch may leave in: square to it,
   * and not within half a track of a corner, where the branch would also touch
   * the leg behind the corner.
   */
  private branchExits(net: RoutedNet, route: GridRoute): Uint8Array {
    const known = this.branchMemo.get(route);
    if (known) return known;
    const { nodes } = route;
    const exits = new Uint8Array(nodes.length);
    const margin = Math.ceil((net.profile.widthMm * NM) / 2 / this.grid.step);
    let from = 0;
    for (let i = 1; i <= nodes.length; i += 1) {
      const heading =
        i < nodes.length ? this.stepDirection(nodes[i - 1]!, nodes[i]!) : -1;
      const before =
        i - 1 > from
          ? this.stepDirection(nodes[i - 2]!, nodes[i - 1]!)
          : heading;
      if (i < nodes.length && heading >= 0 && heading === before) continue;
      // nodes[from … i - 1] lie on one straight piece.
      if (before >= 0) {
        for (let k = from + margin + 1; k < i - 1 - margin; k += 1) {
          exits[k] = squareTo(before);
        }
      }
      from = heading < 0 ? i : i - 1;
    }
    this.branchMemo.set(route, exits);
    return exits;
  }

  /** Direction from one node to its neighbour; -1 across layers. */
  private stepDirection(from: number, to: number): number {
    const { cells, width } = this.grid;
    if (Math.floor(from / cells) !== Math.floor(to / cells)) return -1;
    const a = from % cells;
    const b = to % cells;
    const ay = Math.floor(a / width);
    const by = Math.floor(b / width);
    return directionOf(b - by * width - (a - ay * width), by - ay);
  }

  private boxOf(
    net: RoutedNet,
    find: (group: number, task: number) => number,
    side: number,
  ): Box {
    const { grid } = this;
    const box: Box = {
      x0: grid.width,
      y0: grid.height,
      x1: -1,
      y1: -1,
      layers: 0,
      zone: false,
      size: 0,
    };
    this.eachAccess(net, find, 0, (access) => {
      if (access.side !== side) return;
      const { node } = access;
      const layer = Math.floor(node / grid.cells);
      const cell = node - layer * grid.cells;
      const y = Math.floor(cell / grid.width);
      const x = cell - y * grid.width;
      box.x0 = Math.min(box.x0, x);
      box.y0 = Math.min(box.y0, y);
      box.x1 = Math.max(box.x1, x);
      box.y1 = Math.max(box.y1, y);
      box.layers |= 1 << layer;
    });
    net.islands.forEach((list, g) => {
      if (find(g, -1) !== side) return;
      for (const island of net.groups[g]!.islands) {
        const l = grid.layers.indexOf(island.layer);
        if (l >= 0 && list.length > 0) {
          box.zone = true;
          box.layers |= 1 << l;
        }
      }
    });
    box.size = box.x1 - box.x0 + (box.y1 - box.y0);
    return box;
  }

  /** The straight pieces and the vias of a path. */
  private copperAlong(
    nodes: readonly number[],
  ): Pick<GridRoute, "segments" | "viaCells"> {
    const { grid } = this;
    const segments: RouteSegment[] = [];
    const viaCells: number[] = [];
    let heading = -1;
    for (let i = 1; i < nodes.length; i += 1) {
      const d = this.stepDirection(nodes[i - 1]!, nodes[i]!);
      if (d < 0) {
        viaCells.push(nodes[i]! % grid.cells);
        heading = -1;
        continue;
      }
      const p = nodePoint(grid, nodes[i]!);
      const current = segments[segments.length - 1];
      if (d === heading && current) {
        current.bx = p.x;
        current.by = p.y;
      } else {
        const q = nodePoint(grid, nodes[i - 1]!);
        const layer = Math.floor(nodes[i]! / grid.cells);
        segments.push({ layer, ax: q.x, ay: q.y, bx: p.x, by: p.y });
      }
      heading = d;
    }
    return { segments, viaCells };
  }

  private linkAt(
    net: RoutedNet,
    find: (group: number, task: number) => number,
    node: number,
    side: number,
    present: number,
  ): RouteLink {
    const { terminals } = net;
    for (let i = 0; i < terminals.nodes.length; i += 1) {
      const group = terminals.groups[i]!;
      if (terminals.nodes[i] === node && find(group, -1) === side) {
        return {
          group,
          task: -1,
          exits: terminals.exits[i]!,
          anchor: terminals.anchors[i]!,
          neck: null,
        };
      }
    }
    let neck: PadNeck | null = null;
    let least = Infinity;
    for (const n of net.necks) {
      if (n.gate !== node || find(n.group, -1) !== side) continue;
      const cost = this.neckCost(net, n, present);
      if (cost < least) [neck, least] = [n, cost];
    }
    if (neck) {
      const { group, exits } = neck;
      return { group, task: -1, exits, anchor: -1, neck };
    }
    const cell = node % this.grid.cells;
    for (const task of net.tasks) {
      const { route } = task;
      if (!route || find(-1, task.index) !== side) continue;
      const at = route.nodes.indexOf(node);
      const onVia = route.viaCells.includes(cell);
      if (at < 0 && !onVia) continue;
      const exits = onVia ? ALL_EXITS : this.branchExits(net, route)[at]!;
      return { group: -1, task: task.index, exits, anchor: -1, neck: null };
    }
    const { group } = this.islandGroup[this.search.islandAt[node]!]!;
    return { group, task: -1, exits: ALL_EXITS, anchor: -1, neck: null };
  }
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  layers: number;
  /** The side contains zone copper, so it is not one spot. */
  zone: boolean;
  size: number;
}

/** A node owned by nobody, or only near the net's own copper. */
const mayPass = (owner: number, net: number): boolean =>
  owner === 0 || owner === net;

function isLayerChange(
  grid: RouteGrid,
  before: number | undefined,
  node: number,
): boolean {
  return (
    before !== undefined &&
    Math.floor(before / grid.cells) !== Math.floor(node / grid.cells)
  );
}
