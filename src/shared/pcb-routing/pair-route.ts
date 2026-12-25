import type { PcbCopperLayerId, PcbPointMm } from "../../sdks/designer";
import type { DrcPad, LegalityContext } from "../drc/drc-context";
import { regionContainsPoint } from "../pcb-geometry/board-region";
import { buildFields } from "./autoroute/fields";
import { DIR_X, DIR_Y, directionOf, type RouteGrid } from "./autoroute/grid";
import { ObstacleIndex, padRef, type Obstacle } from "./autoroute/obstacles";
import { RuleBook } from "./autoroute/rules";
import {
  makeShape,
  NM,
  rasterInterior,
  segmentWithin,
} from "./autoroute/shape";
import { CopperRoom } from "./copper-room";
import {
  fanOut,
  laneLine,
  locate,
  move,
  reversed,
  stepLength,
  throughVia,
  trackAlong,
  viaReachNm,
  type LaneSizes,
  type Line,
  type Side,
  type ViaKind,
} from "./pair-lanes";
import {
  CORNER_SHIFT,
  nearestCell,
  PairSearch,
  pointOf,
  type Change,
  type Exit,
  type Found,
  type Run,
} from "./pair-search";
import { mmToNm, type PointNm } from "./types";

/** The two pads a pair leaves from or arrives at. */
export interface PairPads {
  p: DrcPad;
  n: DrcPad;
}

export interface PairLeg {
  from: PairPads;
  to: PairPads;
  /** Layers the tracks may use. */
  layers: readonly PcbCopperLayerId[];
  /** Places the pair passes in order. */
  throughMm: readonly PcbPointMm[];
  /** P and N may change sides, at two vias one behind the other. */
  maySwap: boolean;
}

export interface PairSizes {
  widthMm: number;
  gapMm: number;
  /** Largest gap at which the two nets still count as coupled. */
  windowMm: number;
}

export interface PairTrack {
  netId: string;
  layer: PcbCopperLayerId;
  pointsNm: PointNm[];
}

export interface PairVia {
  netId: string;
  centerMm: PcbPointMm;
  diameterMm: number;
  drillMm: number;
}

export interface PairBlocker {
  obstacle: Pick<Obstacle, "kind" | "id" | "netId">;
  layer: PcbCopperLayerId;
  atMm: PcbPointMm;
}

export type PairRouteResult =
  | {
      ok: true;
      tracks: PairTrack[];
      vias: PairVia[];
      /** Middle of each via change. */
      changes: Array<{ kind: ViaKind; atMm: PcbPointMm }>;
      lengthMm: number;
      /**
       * P and N lie the other way round at one end, so the pair had to go around
       * its pads; with the length of the way on which they change sides, if any.
       */
      turned?: { swappedLengthMm: number | null };
    }
  | {
      ok: false;
      /**
       * `exit`    - no way out of the pads of `end`.
       * `point`   - nothing fits at the place `through[index]`.
       * `swap`    - only a way on which P and N change sides exists.
       * `no-path` - something is in the way: `blockers`.
       * `effort`  - the search ended before it found a way.
       */
      reason: "exit" | "point" | "swap" | "no-path" | "effort";
      end?: "from" | "to";
      index?: number;
      swapAtMm?: PcbPointMm;
      blockers: PairBlocker[];
    };

/** A grid finer than half the pitch lets the inner track of two corners vanish. */
const STEP_PER_PITCH = 0.5;
/** The outer corner of a track 45° around the centre line lies this much further out. */
const CORNER = 1 / Math.cos(Math.PI / 8);
const MAX_NODES = 3_000_000;
const MAX_EXIT_MM = 5;
const MAX_BLOCKERS = 4;
/** Cost of a step so close to the pads of the leg that the pair would run beside its own way out of them. */
const NEAR_PADS_STEPS = 4;
/** Cost of a step through the zone of another net, as for the autorouter: a slit there parts the return current. */
const ZONE_STEPS = 2;
/** Cost of the length by which one track leaves its pad later than the other. */
const UNEVEN_STEPS = 10;
/** Cost of one step through something that is in the way, for the search that names it. */
const BLOCKED_STEPS = 40;
const P = 1;
const N = 2;

interface Lanes {
  tracks: Array<PairTrack & { net: 1 | 2 }>;
  vias: Array<PairVia & { net: 1 | 2; at: PointNm }>;
}

/** Routes one leg of a pair as a coupled pair; `ctx` holds everything it has to keep away from. */
export function routePair(
  ctx: LegalityContext,
  nets: { pNetId: string; nNetId: string },
  sizes: PairSizes,
  leg: PairLeg,
): PairRouteResult {
  // The second try keeps the centre line half a step further away: ends off the grid need it.
  for (const spare of [0, 0.75]) {
    const result = new LegRouter(ctx, nets, sizes, leg, spare).route();
    if (result) return result;
  }
  return { ok: false, reason: "effort", blockers: [] };
}

class LegRouter {
  private readonly rooms: { 1: CopperRoom; 2: CopperRoom };
  readonly lane: LaneSizes;
  readonly pitch: number;
  /** A piece shorter than the track is wide counts as no way of its own when the DRC measures the length. */
  readonly leastPiece: number;
  readonly grid: RouteGrid;
  private readonly index: ObstacleIndex;
  /** Per node what a step to it costs; 0 = the pair does not fit with its centre there. */
  readonly open: Uint8Array;
  /** Per cell, a bit per axis (0°, 45°, 90°, 135°) on which two vias side by side seem to fit. */
  readonly viaAxes: Uint8Array;
  private readonly from: PointNm;
  private readonly to: PointNm;
  private readonly viaMm: { diameter: number; drill: number };
  private readonly way: PairSearch;

  constructor(
    private readonly ctx: LegalityContext,
    private readonly nets: { pNetId: string; nNetId: string },
    private readonly sizes: PairSizes,
    private readonly leg: PairLeg,
    spareSteps: number,
  ) {
    const { widthMm, gapMm } = sizes;
    const { layers } = leg;
    const rooms = (this.rooms = {
      1: new CopperRoom(ctx, nets.pNetId, { widthMm }, layers),
      2: new CopperRoom(ctx, nets.nNetId, { widthMm }, layers),
    });
    const profiles = [rooms[1].profile, rooms[2].profile];
    const viaMm = (this.viaMm = {
      diameter: Math.max(...profiles.map((item) => item.viaDiameterMm)),
      drill: Math.max(...profiles.map((item) => item.viaDrillMm)),
    });
    const pitch = (this.pitch = mmToNm(widthMm + gapMm));
    this.leastPiece = mmToNm(widthMm) + 5_000;
    this.lane = laneSizes(ctx, nets, layers, widthMm, viaMm, pitch);

    this.from = middle(leg.from);
    this.to = middle(leg.to);
    const grid = (this.grid = pairGrid(ctx, layers, pitch, this.from));
    const reachMm =
      widthMm + (pitch * CORNER + 2 * spareSteps * grid.step) / NM;
    const wide = profiles.map((profile, index) => ({
      ...profile,
      index,
      // The centre line must reserve the full pair envelope on every layer.
      // Individual conductor widths would let an earlier leg block a later exit.
      widthMm: reachMm,
      widthsMm: new Map<PcbCopperLayerId, number>(),
      viaDiameterMm: viaMm.diameter,
      viaDrillMm: viaMm.drill,
    }));
    const { minX, minY, maxX, maxY } = ctx.boardRegion.bounds;
    this.index = new ObstacleIndex(rooms[1].obstacles, wide, {
      minX: minX * NM,
      minY: minY * NM,
      maxX: maxX * NM,
      maxY: maxY * NM,
    });
    const owners = new Map([
      [nets.pNetId, P],
      [nets.nNetId, N],
    ]);
    const fields = buildFields(
      ctx,
      grid,
      this.index,
      wide,
      rooms[1].layers,
      (netId) => owners.get(netId) ?? 3,
    );
    const [p, n] = [fields[0]!, fields[1]!];
    this.open = Uint8Array.from(p.tracks, (owner, i) =>
      owner === 0 && n.tracks[i] === 0 ? 1 : 0,
    );
    this.priceZones();
    for (const [pads, center] of [
      [leg.from, this.from],
      [leg.to, this.to],
    ] as const) {
      const apart = Math.hypot(
        pads.p.center.x - pads.n.center.x,
        pads.p.center.y - pads.n.center.y,
      );
      this.priceDisc(
        center,
        (apart / 2 + sizes.windowMm + widthMm) * NM + pitch / 2,
      );
    }
    this.viaAxes = new Uint8Array(grid.cells);
    if (layers.length > 1) this.markViaAxes(p.vias, n.vias);
    this.way = new PairSearch(this, this, (runs, change, side, ends) => {
      const lanes = this.lanes(runs, [change], side, ends);
      return lanes !== null && !this.collides(lanes);
    });
  }

  /** Null when there is a way on the grid, but no room for the copper along it. */
  route(): PairRouteResult | null {
    const { leg } = this;
    const across = this.acrossPart();
    if (across) return across;
    const { exits: starts, blockers } = this.exits(leg.from, this.from);
    if (!starts.length)
      return { ok: false, reason: "exit", end: "from", blockers };
    const { exits: goals, blockers: atGoal } = this.exits(leg.to, this.to);
    if (!goals.length)
      return { ok: false, reason: "exit", end: "to", blockers: atGoal };
    const stops: number[] = [];
    for (const [index, point] of leg.throughMm.entries()) {
      const cell = nearestCell(this.grid, { x: point.x * NM, y: point.y * NM });
      if (cell !== null && cell === stops.at(-1)) continue;
      if (cell === null || !this.layersOpen(cell)) {
        return {
          ok: false,
          reason: "point",
          index,
          blockers: this.blockersAt(point),
        };
      }
      stops.push(cell);
    }

    const straight = this.way.find(starts, goals, stops, false);
    // The ends that face each other, where P and N would have to cross between them.
    const facing = [this.facing(starts, 1), this.facing(goals, -1)] as const;
    const isTurned =
      facing.every((exits) => exits.length) &&
      !facing[0].some((start) =>
        facing[1].some((goal) => goal.side === -start.side),
      );
    const swapped =
      leg.layers.length === 1 || (straight.kind === "found" && !isTurned)
        ? null
        : this.way.find(
            ...(isTurned ? facing : ([starts, goals] as const)),
            stops,
            true,
          );
    if (swapped?.kind === "found") {
      if (
        leg.maySwap &&
        (straight.kind !== "found" || swapped.lengthNm < straight.lengthNm)
      )
        return this.finish(swapped);
      const change = swapped.changes.find(({ kind }) => kind === "swap");
      if (straight.kind !== "found" && change)
        return {
          ok: false,
          reason: "swap",
          swapAtMm: toMm(change.center.at),
          blockers: [],
        };
    }
    if (straight.kind === "found") {
      const result = this.finish(straight);
      return result && isTurned
        ? {
            ...result,
            turned: {
              swappedLengthMm:
                swapped?.kind === "found" ? swapped.lengthNm / NM : null,
            },
          }
        : result;
    }
    const inTheWay = this.inTheWay(starts, goals, stops);
    return {
      ok: false,
      reason: inTheWay.length ? "no-path" : "effort",
      blockers: inTheWay,
    };
  }

  /**
   * From pin to pin of one part, such as in and out of an ESD array, each net
   * runs straight: other pins stand between the two, and the way is short.
   */
  private acrossPart(): PairRouteResult | null {
    const { from, to, layers } = this.leg;
    const partOf = ({ anchor }: DrcPad) =>
      anchor.kind === "pad" ? anchor.placementId : null;
    const pads = [from.p, from.n, to.p, to.n];
    if (partOf(from.p) === null || new Set(pads.map(partOf)).size > 1)
      return null;
    for (const layer of layers) {
      if (!pads.every((pad) => pad.layers.includes(layer))) continue;
      const tracks = ([P, N] as const).map((net) => {
        const side = net === P ? "p" : "n";
        return {
          net,
          netId: this.netId(net),
          layer,
          pointsNm: [toNmPoint(from[side].center), toNmPoint(to[side].center)],
        };
      });
      const runs = tracks.map(({ pointsNm: [a, b] }) => ({
        dir: directionOf(b!.x - a!.x, b!.y - a!.y),
        nm: Math.hypot(b!.x - a!.x, b!.y - a!.y),
      }));
      if (
        runs[0]!.dir < 0 ||
        runs[0]!.dir !== runs[1]!.dir ||
        this.collides({ tracks, vias: [] })
      )
        continue;
      return {
        ok: true,
        tracks: tracks.map(({ net: _net, ...track }) => track),
        vias: [],
        changes: [],
        lengthMm: Math.max(...runs.map((run) => run.nm)) / NM,
      };
    }
    return null;
  }

  /** The ways out of one end that lead towards the other end. */
  private facing(exits: readonly Exit[], sign: 1 | -1): Exit[] {
    const [dx, dy] = [
      sign * (this.to.x - this.from.x),
      sign * (this.to.y - this.from.y),
    ];
    return exits.filter(({ dir }) => dx * DIR_X[dir]! + dy * DIR_Y[dir]! >= 0);
  }

  /** Ways out of two pads: straight, together to the gap, then on until the pair is clear of the pads; and what closes the others. */
  private exits(
    { p, n }: PairPads,
    center: PointNm,
  ): { exits: Exit[]; blockers: PairBlocker[] } {
    const { grid, leg, pitch } = this;
    const [pAt, nAt] = [toNmPoint(p.center), toNmPoint(n.center)];
    const apart = Math.hypot(pAt.x - nAt.x, pAt.y - nAt.y);
    const exits: Exit[] = [];
    const atPads: PairBlocker[] = [];
    const behind: PairBlocker[] = [];
    // Pads off the grid need room for the step onto their middle.
    const nearestPoint = pointOf(
      this.grid,
      nearestCell(this.grid, center) ?? 0,
    );
    const spare =
      nearestPoint.x === center.x && nearestPoint.y === center.y ? 0 : 1;
    for (let layer = 0; layer < leg.layers.length; layer += 1) {
      const name = leg.layers[layer]!;
      if (!p.layers.includes(name) || !n.layers.includes(name)) continue;
      for (let dir = 0; dir < 8; dir += 1) {
        const axis = { at: center, dir };
        const length = stepLength(dir);
        const [atP, atN] = [locate(axis, pAt), locate(axis, nAt)];
        // One pad behind the other: the track of one would run through the other.
        if (Math.abs(atP.left - atN.left) * length < apart / 2) continue;
        const side: Side = atP.left > atN.left ? 1 : -1;
        const straightNm = Math.max(farEdge(p, axis), farEdge(n, axis));
        const bendNm =
          Math.max(Math.abs(atP.left), Math.abs(atN.left)) * length;
        const least =
          straightNm + bendNm + CORNER_SHIFT * pitch + this.leastPiece;
        const stepNm = grid.step * length;
        /** Where the pair first runs side by side. */
        let together: PointNm | null = null;
        let isClear = false;
        for (
          let k = Math.ceil(least / stepNm) + spare;
          k * stepNm < least + MAX_EXIT_MM * NM;
          k += 1
        ) {
          const cell = nearestCell(this.grid, move(axis, k * grid.step, 0));
          if (cell === null) break;
          const until = pointOf(this.grid, cell);
          const lanes = this.fanLanes(
            { p: pAt, n: nAt },
            axis,
            side,
            straightNm,
            until,
            name,
          );
          const found =
            lanes &&
            (this.collides(lanes) ??
              this.ownCopper(lanes, axis, straightNm + bendNm, [p, n]));
          if (!lanes || found) {
            if (found && !together) atPads.push(found);
            break;
          }
          together ??= until;
          if (!this.open[layer * grid.cells + cell]) continue;
          exits.push({
            layer,
            dir,
            side,
            cell,
            straightNm,
            reachNm: k * stepNm,
            // Where one pad lies further back, its track runs longer, and beside the other one too far away.
            cost:
              NEAR_PADS_STEPS * k * stepNm +
              UNEVEN_STEPS * Math.abs(atP.along - atN.along) * length,
          });
          isClear = true;
          break;
        }
        if (together && !isClear)
          behind.push(...this.blockersAt(toMm(together), layer));
      }
    }
    return { exits, blockers: distinct([...behind, ...atPads]) };
  }

  /** The two tracks from the pads to the place `until`. */
  private fanLanes(
    pads: { p: PointNm; n: PointNm },
    axis: Line,
    side: Side,
    straightNm: number,
    until: PointNm,
    layer: PcbCopperLayerId,
  ): Lanes | null {
    const tracks: Lanes["tracks"] = [];
    for (const net of [P, N] as const) {
      const lane = laneLine(
        axis,
        (net === P ? side : -side) as Side,
        this.lane,
      );
      const pad = net === P ? pads.p : pads.n;
      const fan = fanOut(
        pad,
        axis.dir,
        lane,
        straightNm - locate(axis, pad).along * stepLength(axis.dir),
      );
      const end = move(lane, Math.round(locate(lane, until).along), 0);
      const pointsNm = trackAlong(fan.start, [...fan.lines, lane], end);
      if (!pointsNm) return null;
      tracks.push({ net, netId: this.netId(net), layer, pointsNm });
    }
    return { tracks, vias: [] };
  }

  private netId(net: 1 | 2): string {
    return net === P ? this.nets.pNetId : this.nets.nNetId;
  }

  /** What stands in the way of finished copper, exactly. */
  private collides({ tracks, vias }: Lanes): PairBlocker | null {
    for (const { net, netId, layer, pointsNm } of tracks) {
      for (let i = 1; i < pointsNm.length; i += 1) {
        const [a, b] = [pointsNm[i - 1]!, pointsNm[i]!];
        const obstacle = this.rooms[net].trackBlocker(
          layer,
          a,
          b,
          (o) => o.passNetId !== netId,
        );
        if (obstacle) return { obstacle, layer, atMm: closest(obstacle, a, b) };
      }
    }
    for (const { net, centerMm } of vias) {
      const blocker = this.rooms[net].viaBlocker(centerMm);
      if (blocker)
        return {
          obstacle: blocker.obstacle,
          layer: this.leg.layers[0]!,
          atMm: centerMm,
        };
    }
    return null;
  }

  /**
   * Copper of the two nets themselves that a way out of the pads runs over,
   * once the pair is together: on top of an earlier leg it would make a loop
   * past the part between them.
   */
  private ownCopper(
    { tracks }: Lanes,
    axis: Line,
    togetherNm: number,
    pads: readonly DrcPad[],
  ): PairBlocker | null {
    const own = new Set(pads.map(padRef));
    for (const { net, netId, layer, pointsNm } of tracks) {
      const b = pointsNm.at(-1)!;
      const a = move(
        { at: b, dir: axis.dir },
        Math.round(togetherNm / stepLength(axis.dir) - locate(axis, b).along),
        0,
      );
      const half = (this.sizes.widthMm / 2) * NM;
      const obstacle = this.rooms[net].trackBlocker(
        layer,
        a,
        b,
        ({ passNetId, kind, id, shape }) =>
          passNetId === netId &&
          !(kind === "pad" && own.has(id)) &&
          segmentWithin(shape, shape.radius + half, a.x, a.y, b.x, b.y),
      );
      if (obstacle) return { obstacle, layer, atMm: closest(obstacle, a, b) };
    }
    return null;
  }

  private priceZones(): void {
    const { grid, open, nets } = this;
    for (const { layer, netId, region } of this.ctx.copperZones) {
      const base = grid.layers.indexOf(layer) * grid.cells;
      if (base < 0 || netId === nets.pNetId || netId === nets.nNetId) continue;
      const price = (from: number, to: number) => {
        for (let node = base + from; node <= base + to; node += 1)
          if (open[node]) open[node] = ZONE_STEPS;
      };
      if (region.kind === "board") price(0, grid.cells - 1);
      else {
        const rings = [region.pointsMm, ...(region.holesMm ?? [])];
        rasterInterior(
          grid,
          rings.map((ring) => makeShape(ring, 0, true)),
          price,
        );
      }
    }
  }

  private priceDisc(center: PointNm, radius: number): void {
    const { grid, open } = this;
    const from = pointOf(
      this.grid,
      nearestCell(this.grid, {
        x: Math.max(grid.originX, center.x - radius),
        y: Math.max(grid.originY, center.y - radius),
      }) ?? 0,
    );
    for (let y = from.y; y <= center.y + radius; y += grid.step) {
      for (let x = from.x; x <= center.x + radius; x += grid.step) {
        const cell =
          Math.hypot(x - center.x, y - center.y) < radius
            ? nearestCell(this.grid, { x, y })
            : null;
        for (
          let layer = 0;
          cell !== null && layer < grid.layers.length;
          layer += 1
        ) {
          if (open[layer * grid.cells + cell])
            open[layer * grid.cells + cell]! *= NEAR_PADS_STEPS;
        }
      }
    }
  }

  private markViaAxes(p: Int16Array, n: Int16Array): void {
    const { grid, lane, viaAxes } = this;
    const out = Math.max(lane.half, lane.viaHalf);
    for (let axis = 0; axis < 4; axis += 1) {
      const k = Math.round(out / stepLength(axis) / grid.step);
      const [dx, dy] = [-DIR_Y[axis]! * k, DIR_X[axis]! * k];
      const clear = (field: Int16Array, x: number, y: number, own: number) => {
        if (x < 0 || y < 0 || x >= grid.width || y >= grid.height) return false;
        const owner = field[y * grid.width + x]!;
        return owner === 0 || owner === own;
      };
      for (let y = 0, cell = 0; y < grid.height; y += 1) {
        for (let x = 0; x < grid.width; x += 1, cell += 1) {
          if (
            (clear(p, x + dx, y + dy, P) && clear(n, x - dx, y - dy, N)) ||
            (clear(p, x - dx, y - dy, P) && clear(n, x + dx, y + dy, N))
          ) {
            viaAxes[cell]! |= 1 << axis;
          }
        }
      }
    }
  }

  private layersOpen(cell: number): boolean {
    return this.leg.layers.some(
      (_, layer) => this.open[layer * this.grid.cells + cell],
    );
  }

  /** The copper along a way found on the grid; null when it does not fit. */
  private finish(
    found: Found,
  ): Extract<PairRouteResult, { ok: true }> | null {
    for (const way of [this.onto(found), found]) {
      const lanes =
        way &&
        this.lanes(way.runs, way.changes, way.start.side, {
          start: way.start,
          goal: way.goal,
        });
      if (!lanes || this.collides(lanes)) continue;
      return {
        ok: true,
        tracks: lanes.tracks.map(({ netId, layer, pointsNm }) => ({
          netId,
          layer,
          pointsNm,
        })),
        vias: lanes.vias.map(({ netId, centerMm, diameterMm, drillMm }) => ({
          netId,
          centerMm,
          diameterMm,
          drillMm,
        })),
        changes: way.changes.map(({ kind, center }) => ({
          kind,
          atMm: toMm(center.at),
        })),
        lengthMm: way.lengthNm / NM,
      };
    }
    return null;
  }

  /**
   * The same way with its last straight on the middle of the pads instead of
   * the grid line beside it; null when there is no room for the step.
   */
  private onto(found: Found): Found | null {
    const runs = found.runs.map((run) => ({ ...run }));
    const changes = found.changes.map((change) => ({ ...change }));
    const last = runs.at(-1)!.line;
    const left = Math.round(locate(last, this.to).left);
    if (left === 0) return found;
    const shift = (line: Line): Line => ({
      at: move(line, 0, left),
      dir: line.dir,
    });
    let i = runs.length - 1;
    for (;;) {
      const change = changes.find((item) => item.after === i - 1);
      if (!change) break;
      i -= 1;
    }
    const straight = runs.map((run) => run.line);
    for (let k = i; k < runs.length; k += 1)
      runs[k]!.line = shift(runs[k]!.line);
    for (const change of changes)
      if (change.after >= i) change.center = shift(change.center);
    if (i > 0) return { ...found, runs, changes };
    // One straight from pads to pads: a step to the side in the middle of its first piece.
    const from = straight[0]!;
    const end = changes[0] ? changes[0].center.at : this.to;
    const until =
      locate(from, end).along -
      (changes[0]
        ? viaReachNm(changes[0].kind, this.lane) / stepLength(from.dir)
        : 0);
    const begin = locate(from, pointOf(this.grid, found.start.cell)).along;
    if (until - begin < Math.abs(left)) return null;
    const bend = {
      at: move(from, Math.round((begin + until - Math.abs(left)) / 2), 0),
      dir: (from.dir + Math.sign(left)) & 7,
    };
    const first = { layer: runs[0]!.layer, line: from };
    return {
      ...found,
      runs: [first, { layer: first.layer, line: bend }, ...runs],
      changes: changes.map((change) => ({
        ...change,
        after: change.after + 2,
      })),
    };
  }

  /** Both tracks along the runs, from pad to pad or, for a piece of the way, between two places. */
  private lanes(
    runs: readonly Run[],
    changes: readonly Change[],
    startSide: Side,
    ends: { start: Exit; goal: Exit } | { from: PointNm; to: PointNm },
  ): Lanes | null {
    const out: Lanes = { tracks: [], vias: [] };
    for (const net of [P, N] as const) {
      const netId = this.netId(net);
      const pick = (pads: PairPads) =>
        toNmPoint((net === P ? pads.p : pads.n).center);
      let side = (net === P ? startSide : -startSide) as Side;
      const firstLane = laneLine(runs[0]!.line, side, this.lane);
      const fan =
        "start" in ends
          ? this.fan(pick(this.leg.from), this.from, ends.start, firstLane)
          : {
              start: move(
                firstLane,
                Math.round(locate(firstLane, ends.from).along),
                0,
              ),
              lines: [],
            };
      let start = fan.start;
      let lines: Line[] = [...fan.lines];
      for (const [i, run] of runs.entries()) {
        const lane = laneLine(run.line, side, this.lane);
        lines.push(lane);
        const change = changes.find((item) => item.after === i);
        let end: PointNm;
        let next: ReturnType<typeof throughVia> | null = null;
        if (change) {
          next = throughVia(change.kind, change.center, side, this.lane);
          lines.push(...next.before);
          end = next.via;
        } else if (i < runs.length - 1) {
          continue;
        } else if ("goal" in ends) {
          const last = this.fan(
            pick(this.leg.to),
            this.to,
            ends.goal,
            reversed(lane),
          );
          lines.push(...last.lines.reverse().map(reversed));
          end = last.start;
        } else {
          end = move(lane, Math.round(locate(lane, ends.to).along), 0);
        }
        const pointsNm = trackAlong(start, lines, end);
        if (!pointsNm) return null;
        out.tracks.push({
          net,
          netId,
          layer: this.leg.layers[run.layer]!,
          pointsNm,
        });
        if (next) {
          out.vias.push({
            net,
            netId,
            at: end,
            centerMm: toMm(end),
            diameterMm: this.viaMm.diameter,
            drillMm: this.viaMm.drill,
          });
          start = end;
          lines = [...next.after];
          side = next.side;
        }
      }
    }
    return out;
  }

  private fan(
    pad: PointNm,
    center: PointNm,
    { dir, straightNm }: Exit,
    lane: Line,
  ) {
    return fanOut(
      pad,
      dir,
      lane,
      straightNm - locate({ at: center, dir }, pad).along * stepLength(dir),
    );
  }

  /** The obstacles on the way that crosses the fewest of them. */
  private inTheWay(
    starts: readonly Exit[],
    goals: readonly Exit[],
    stops: readonly number[],
  ): PairBlocker[] {
    const { grid, open, leg } = this;
    const onBoard = new Int8Array(grid.cells);
    const isOnBoard = (cell: number): boolean => {
      onBoard[cell] ||= regionContainsPoint(
        this.ctx.boardRegion,
        toMm(pointOf(this.grid, cell)),
      )
        ? 1
        : -1;
      return onBoard[cell] === 1;
    };
    const stepCost = (node: number) =>
      open[node] || (isOnBoard(node % grid.cells) ? BLOCKED_STEPS : Infinity);
    const nodes = grid.cells * leg.layers.length;
    const nodeOf = ({ layer, cell }: Exit) => layer * grid.cells + cell;
    const places = [
      starts.map(nodeOf),
      ...stops.map((cell) =>
        leg.layers.map((_, layer) => layer * grid.cells + cell),
      ),
      goals.map(nodeOf),
    ];
    let blockers: PairBlocker[] = [];
    for (let i = 1; i < places.length; i += 1) {
      const { came, costs } = this.way.flood(
        places[i]!.map((place) => ({ place, cost: 0 })),
        new Set(places[i - 1]!),
        stepCost,
        false,
      );
      const first = places[i - 1]!.reduce((a, b) =>
        costs[b]! < costs[a]! ? b : a,
      );
      for (
        let node = first;
        node !== -1 && blockers.length < MAX_BLOCKERS;
        node = came[node]!
      ) {
        if (open[node]) continue;
        const found = this.blockersAt(
          toMm(pointOf(this.grid, node % grid.cells)),
          Math.floor(node / grid.cells),
        );
        blockers = distinct([...blockers, ...found]);
      }
    }
    return blockers;
  }

  /** What keeps the pair away from a place. */
  private blockersAt(atMm: PcbPointMm, onLayer = 0): PairBlocker[] {
    const [x, y] = [atMm.x * NM, atMm.y * NM];
    const { obstacles } = this.index;
    const layer = this.leg.layers[onLayer]!;
    const bit = 1 << this.rooms[1].layers.indexOf(layer);
    const found: PairBlocker[] = [];
    for (const profile of [0, 1]) {
      const reach = this.index.reach("track", profile);
      this.index.near("track", profile, x, y, x, y, (i) => {
        const obstacle = obstacles[i]!;
        if (
          reach[i]! > 0 &&
          obstacle.layerMask & bit &&
          segmentWithin(obstacle.shape, reach[i]!, x, y, x, y)
        ) {
          found.push({ obstacle, layer, atMm });
        }
        return false;
      });
    }
    return distinct(found);
  }
}

/** Each thing once, at the first place, and only a few of them. */
function distinct(blockers: readonly PairBlocker[]): PairBlocker[] {
  const found = new Map<string, PairBlocker>();
  for (const blocker of blockers) {
    const { kind, id } = blocker.obstacle;
    if (!found.has(`${kind}|${id}`)) found.set(`${kind}|${id}`, blocker);
  }
  return [...found.values()].slice(0, MAX_BLOCKERS);
}

const toNmPoint = ({ x, y }: PcbPointMm): PointNm => ({
  x: Math.round(x * NM),
  y: Math.round(y * NM),
});
const toMm = ({ x, y }: PointNm): PcbPointMm => ({ x: x / NM, y: y / NM });

function middle({ p, n }: PairPads): PointNm {
  return toNmPoint({
    x: (p.center.x + n.center.x) / 2,
    y: (p.center.y + n.center.y) / 2,
  });
}

/** How far the copper of a pad reaches along a line, in nm. */
function farEdge(pad: DrcPad, axis: Line): number {
  return (
    Math.max(
      ...pad.ring.map(
        ({ x, y }) => locate(axis, { x: x * NM, y: y * NM }).along,
      ),
    ) * stepLength(axis.dir)
  );
}

/** The point of a track nearest to the middle of an obstacle. */
function closest({ shape }: Obstacle, a: PointNm, b: PointNm): PcbPointMm {
  const [x, y] = [(shape.minX + shape.maxX) / 2, (shape.minY + shape.maxY) / 2];
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const t = Math.max(
    0,
    Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1)),
  );
  return toMm({ x: Math.round(a.x + dx * t), y: Math.round(a.y + dy * t) });
}

function laneSizes(
  ctx: LegalityContext,
  { pNetId, nNetId }: { pNetId: string; nNetId: string },
  layers: readonly PcbCopperLayerId[],
  widthMm: number,
  via: { diameter: number; drill: number },
  pitch: number,
): LaneSizes {
  const rules = new RuleBook(
    ctx,
    { connections: { kind: "nets", netIds: [pNetId, nNetId] } },
    layers,
  );
  const most = (kind: "viaToVia" | "traceToVia") =>
    Math.max(
      ...[...ctx.validCopperLayers].flatMap((layer) => [
        rules.clearance(kind, layer, pNetId, nNetId, null),
        rules.clearance(kind, layer, nNetId, pNetId, null),
      ]),
    );
  // A nanometre more than asked for: places are rounded to whole ones.
  const passing = ((via.diameter + widthMm) / 2) * NM + most("traceToVia") + 2;
  const apart =
    Math.max(
      via.diameter * NM + most("viaToVia"),
      via.drill * NM +
        rules.holeToHole(pNetId, { netId: nNetId, isVia: true, atMm: null }),
    ) + 2;
  return {
    half: pitch / 2 + 1,
    // The track of one net starts to bend away before the via of the other.
    viaHalf:
      Math.max(apart, Math.sqrt(Math.max(0, 2 * passing ** 2 - pitch ** 2))) /
      2,
    passing,
    swapHalf: Math.max(apart, Math.SQRT2 * passing) / 2,
  };
}

/** A grid with a node on `from`, so that the pair leaves those pads in the middle. */
function pairGrid(
  ctx: LegalityContext,
  layers: readonly PcbCopperLayerId[],
  pitch: number,
  from: PointNm,
): RouteGrid {
  const { minX, minY, maxX, maxY } = ctx.boardRegion.bounds;
  const size = (step: number) => {
    const [left, down] = [
      Math.floor((from.x - minX * NM) / step),
      Math.floor((from.y - minY * NM) / step),
    ];
    return {
      left,
      down,
      width: left + Math.floor((maxX * NM - from.x) / step) + 1,
      height: down + Math.floor((maxY * NM - from.y) / step) + 1,
    };
  };
  let step = Math.ceil(STEP_PER_PITCH * pitch);
  while (size(step).width * size(step).height * layers.length > MAX_NODES)
    step = Math.ceil(step * 1.1);
  const { left, down, width, height } = size(step);
  return {
    step,
    originX: from.x - left * step,
    originY: from.y - down * step,
    width,
    height,
    cells: width * height,
    layers,
  };
}
