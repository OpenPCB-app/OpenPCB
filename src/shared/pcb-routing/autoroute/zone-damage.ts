import type {
  PcbCopperLayerId,
  PcbPointMm,
  RatsnestEndpoint,
} from "../../../sdks/designer";
import { copperNecks } from "../../drc/checks/copper-shape";
import { resolveSeverity } from "../../drc/severity";
import type { EffectiveCopperZone } from "../../pcb-areas/copper-zones";
import { zoneMinThicknessMm } from "../../pcb-areas/pour-params";
import { endpointKey, type BoardState, type CopperGroup } from "./board-state";
import { DIR_X, DIR_Y, type RouteGrid } from "./grid";
import { MinHeap } from "./min-heap";
import { nodePoint } from "./net-terminals";
import { padShape } from "./obstacles";
import type { Failure } from "./diagnose";
import { joinKey, type Wanted } from "./pass";
import { without, type PlacedCopper } from "./placed-copper";
import {
  makeShape,
  NM,
  rasterCapsule,
  rasterCopper,
  rasterInterior,
  segmentSegmentSq,
} from "./shape";
import type { AutorouteBlocker } from "./types";

/** A strip of a zone that new copper has to leave alone. */
export interface ZoneReserve {
  netId: string;
  layer: PcbCopperLayerId;
  pointsMm: PcbPointMm[];
  halfWidthMm: number;
}

/** One place where new copper did a zone harm, and the copper that did it. */
export interface ZoneDamage {
  netId: string;
  /** Pins that lost each other; absent for zones that did, and for necks. */
  cut?: Wanted;
  blamed: PlacedCopper[];
  reserves: ZoneReserve[];
  blocker: AutorouteBlocker;
}

/** Two necks this close are the same one, moved a little by the refill. */
const SAME_NECK_MM = 0.2;
/** The copper on both sides of a neck lies within this distance of it. */
const NECK_RIM_MM = 0.8;
const MAX_MAP_CELLS = 250_000;
const MAX_NECK_MAP_CELLS = 1_500_000;
const MAP_STEP_MM = 0.1;
/** Going through ground the zone lost costs this much more than what is left. */
const LOST_FACTOR = 20;

export function sameGroup(board: BoardState, w: Wanted): boolean {
  const a = board.groupOf(w.netId, w.from);
  return a >= 0 && a === board.groupOf(w.netId, w.to);
}

export function openJoins(
  board: BoardState,
  wanted: readonly Wanted[],
): Wanted[] {
  return wanted.filter((w) => !sameGroup(board, w));
}

/**
 * Pins that were joined on `before` and are not any more: one join per part
 * that broke off. An airwire may lead from there to any other pin of the net,
 * so it names the net, not the pins.
 */
export function lostJoins(before: BoardState, after: BoardState): Wanted[] {
  const out: Wanted[] = [];
  for (const netId of new Set(after.airwires.map((w) => w.netId))) {
    for (const group of before.copperOf(netId).groups) {
      const parts = new Map<number, Pin[]>();
      for (const { anchor, center } of group.pads) {
        if (anchor.kind !== "pad" && anchor.kind !== "freePad") continue;
        const part = after.groupOf(netId, anchor);
        const pins = parts.get(part);
        if (pins) pins.push({ anchor, center });
        else parts.set(part, [{ anchor, center }]);
      }
      const [main, ...rest] = [...parts.values()].sort(
        (a, b) => b.length - a.length,
      );
      for (const part of rest) {
        const [from, to] = closestPins(main!, part);
        out.push({ netId, from, to });
      }
    }
  }
  return out;
}

interface Pin {
  anchor: RatsnestEndpoint;
  center: PcbPointMm;
}

function closestPins(
  a: readonly Pin[],
  b: readonly Pin[],
): [RatsnestEndpoint, RatsnestEndpoint] {
  let best: [Pin, Pin] = [a[0]!, b[0]!];
  let least = Infinity;
  for (const p of a) {
    for (const q of b) {
      const d = Math.hypot(p.center.x - q.center.x, p.center.y - q.center.y);
      if (d >= least) continue;
      least = d;
      best = [p, q];
    }
  }
  return [best[0].anchor, best[1].anchor];
}

export function zoneNetsOf(board: BoardState): string[] {
  return [
    ...new Set(
      board.ctx.copperZones.flatMap((z) => (z.netId === null ? [] : z.netId)),
    ),
  ];
}

/** Zone → index of the group that its largest island belongs to. */
function mainGroups(board: BoardState, netId: string): Map<string, number> {
  const area = new Map<string, number>();
  const out = new Map<string, number>();
  board.copperOf(netId).groups.forEach((group, g) => {
    for (const island of group.islands) {
      if (island.areaMm2 <= (area.get(island.zone) ?? 0)) continue;
      area.set(island.zone, island.areaMm2);
      out.set(island.zone, g);
    }
  });
  return out;
}

/** Pairs of zones of one net that were joined on `before` and are not now. */
export function lostTies(
  before: BoardState,
  after: BoardState,
): Array<{ netId: string; zones: [string, string] }> {
  const out: Array<{ netId: string; zones: [string, string] }> = [];
  for (const netId of zoneNetsOf(before)) {
    const was = mainGroups(before, netId);
    if (was.size < 2) continue;
    const is = mainGroups(after, netId);
    const zones = [...was.keys()];
    for (let i = 1; i < zones.length; i += 1) {
      const other = zones
        .slice(0, i)
        .find((z) => was.get(z) === was.get(zones[i]!));
      if (other === undefined) continue;
      const a = is.get(other);
      if (a === undefined || a !== is.get(zones[i]!)) {
        out.push({ netId, zones: [other, zones[i]!] });
      }
    }
  }
  return out;
}

/** Nets that are worse connected than they were on the board handed in. */
export function brokenNets(board: BoardState, after: BoardState): Set<string> {
  return new Set([
    ...lostJoins(board, after).map((w) => w.netId),
    ...lostTies(board, after).map((t) => t.netId),
  ]);
}

type Neck = ReturnType<typeof copperNecks>[number];

/** By net, or by net and the copper it consists of. */
type NeckMemo = Map<string, Neck[]>;
const neckMemo = new WeakMap<BoardState, NeckMemo>();

const memoOf = (board: BoardState): NeckMemo => {
  let memo = neckMemo.get(board);
  if (!memo) neckMemo.set(board, (memo = new Map()));
  return memo;
};

/**
 * Necks of `nets` on `board`, a state of the run that began with `start`. A
 * zone changes with the copper of every net, tracks change only with their own:
 * those are looked at once per run.
 */
function necksOf(
  start: BoardState,
  board: BoardState,
  nets: Iterable<string>,
): Map<string, Neck[]> {
  const zoneNets = new Set(zoneNetsOf(board));
  const places = new Map(
    [...nets].map((netId): [string, [NeckMemo, string]] => {
      if (zoneNets.has(netId)) return [netId, [memoOf(board), netId]];
      const ids = board
        .copperOf(netId)
        .groups.flatMap((g) => [...g.traceIds, ...g.viaIds]);
      return [netId, [memoOf(start), [netId, ...ids.sort()].join("|")]];
    }),
  );
  const missing = [...places].filter(([, [memo, key]]) => !memo.has(key));
  if (missing.length > 0) {
    for (const [, [memo, key]] of missing) memo.set(key, []);
    // One call for all: most of its work is the same for one net and for many.
    const ids = new Set(missing.map(([netId]) => netId));
    for (const neck of copperNecks(board.ctx, ids)) {
      for (const anchor of neck.anchors) {
        if (anchor.kind !== "net") continue;
        const place = places.get(anchor.netId);
        place?.[0].get(place[1])!.push(neck);
      }
    }
  }
  return new Map(
    [...places].map(([netId, [memo, key]]) => [netId, memo.get(key)!]),
  );
}

/** Necks of `after` that `before` has not, by net. */
function newNecks(
  before: BoardState,
  after: BoardState,
  nets: ReadonlySet<string>,
  onStep: () => void,
): Array<{ netId: string; neck: Neck }> {
  const zoneNets = zoneNetsOf(before);
  const rest = [...nets].filter((id) => !zoneNets.includes(id));
  const found: Array<{ netId: string; neck: Neck }> = [];
  for (const group of [...zoneNets.map((id) => [id]), rest]) {
    for (const [netId, necks] of necksOf(before, after, group)) {
      if (necks.length === 0) continue;
      onStep();
      const known = necksOf(before, before, [netId]).get(netId)!;
      found.push(
        ...necks
          .filter((neck) => !known.some((k) => samePlace(k, neck)))
          .map((neck) => ({ netId, neck })),
      );
    }
    onStep();
  }
  return found;
}

const samePlace = (a: Neck, b: Neck): boolean =>
  a.layer === b.layer &&
  a.locationMm !== undefined &&
  b.locationMm !== undefined &&
  Math.hypot(a.locationMm.x - b.locationMm.x, a.locationMm.y - b.locationMm.y) <
    SAME_NECK_MM;

/**
 * What `placed` did to the zones between the two states: pins and zones that
 * lost each other, and copper that got narrower than the board allows.
 */
export function zoneDamage(
  before: BoardState,
  after: BoardState,
  placed: readonly PlacedCopper[],
  onStep: () => void,
): ZoneDamage[] {
  if (placed.length === 0) return [];
  onStep();
  const { ctx } = before;
  const out: ZoneDamage[] = [];
  const zoneAt = (netId: string, layer: PcbCopperLayerId | null) =>
    ctx.copperZones.find(
      (z) => z.netId === netId && (layer === null || z.layer === layer),
    );
  const reserveWidth = (netId: string, layer: PcbCopperLayerId): number => {
    const zone = zoneAt(netId, layer);
    return zone
      ? zoneMinThicknessMm(zone, ctx.designRules)
      : ctx.designRules.minimums.traceWidthMm;
  };
  const damage = (
    netId: string,
    layer: PcbCopperLayerId | null,
    at: PcbPointMm,
    rest: Pick<ZoneDamage, "blamed" | "reserves" | "cut">,
  ): void => {
    out.push({
      netId,
      ...rest,
      blocker: {
        kind: "zone",
        id: zoneAt(netId, layer)?.id ?? netId,
        netId,
        layer,
        positionMm: at,
      },
    });
  };

  const separated = (
    netId: string,
    a: Side,
    b: Side,
    cut: Wanted | undefined,
  ): void => {
    const foreign = placed.filter((p) => p.netId !== netId);
    const way = closedWay(before, after, netId, [a, b], foreign);
    const first = way?.strips[0];
    const pad = before.copperOf(netId).groups.flatMap((g) => g.pads)[0];
    const place = first?.pointsMm[0] ??
      (cut && before.positionOf(cut.from)) ??
      pad?.center ?? { x: 0, y: 0 };
    damage(netId, first?.layer ?? null, place, {
      ...(cut ? { cut } : {}),
      blamed: way && way.blamed.length > 0 ? way.blamed : foreign,
      reserves: (way?.strips ?? []).map((s) => ({
        netId,
        ...s,
        halfWidthMm: reserveWidth(netId, s.layer),
      })),
    });
  };
  const joinsLost = lostJoins(before, after);
  for (const cut of joinsLost) {
    separated(
      cut.netId,
      { group: after.groupOf(cut.netId, cut.from) },
      { group: after.groupOf(cut.netId, cut.to) },
      cut,
    );
  }
  for (const { netId, zones } of lostTies(before, after)) {
    // The pins tell the same story, and where to look.
    if (joinsLost.some((w) => w.netId === netId)) continue;
    const main = mainGroups(after, netId);
    const [a, b] = zones.map((zone) => ({ group: main.get(zone) ?? -1, zone }));
    separated(netId, a!, b!, undefined);
  }

  onStep();
  const severity = resolveSeverity(
    "COPPER_CONNECTION_WIDTH",
    undefined,
    ctx.board.drcSeverityOverrides,
  );
  if (severity === "ignore") return out;
  const nets = new Set([...zoneNetsOf(before), ...placed.map((p) => p.netId)]);
  for (const { netId, neck } of newNecks(before, after, nets, onStep)) {
    const layer = neck.layer!;
    const at = neck.locationMm!;
    const width = reserveWidth(netId, layer);
    const nearest = nearestTo(placed, layer, at);
    const zone = zoneAt(netId, layer);
    const pressed =
      !zone ||
      (nearest !== null &&
        nearest.gapMm < pourGapMm(before, zone, nearest.piece) + width);
    // Nothing new beside it: it was this narrow all along, and new copper
    // elsewhere made it the only way between the two sides.
    const way = pressed
      ? null
      : closedWay(
          before,
          after,
          netId,
          { neck: at, layer, widthMm: width },
          placed.filter((p) => p.netId !== netId),
        );
    if (way && way.blamed.length > 0) {
      damage(netId, layer, at, {
        blamed: way.blamed,
        reserves: way.strips.map((s) => ({
          netId,
          ...s,
          halfWidthMm: width,
        })),
      });
      continue;
    }
    damage(netId, layer, at, {
      blamed: nearest ? [nearest.piece] : [...placed],
      reserves: [{ netId, layer, pointsMm: [at], halfWidthMm: width }],
    });
  }
  return out;
}

/** Drops what `damage` blames, and notes why. */
export function withoutHarmful(
  placed: readonly PlacedCopper[],
  damage: readonly ZoneDamage[],
  dropped: Map<PlacedCopper, Failure>,
): PlacedCopper[] {
  for (const d of damage) {
    for (const p of d.blamed) {
      const known = dropped.get(p)?.blockers ?? [];
      dropped.set(p, { reason: "plane-cut", blockers: [...known, d.blocker] });
    }
  }
  return without(placed, new Set(damage.flatMap((d) => d.blamed)));
}

/** Gives each open join that lost its copper the reason that copper went. */
export function explainDropped(
  failures: Map<string, Failure>,
  open: readonly Wanted[],
  dropped: ReadonlyMap<PlacedCopper, Failure>,
): void {
  for (const w of open) {
    if (failures.has(joinKey(w))) continue;
    const pins = [endpointKey(w.from), endpointKey(w.to)];
    for (const [p, failure] of dropped) {
      if (p.netId !== w.netId || !pins.some((k) => p.pins.has(k))) continue;
      failures.set(joinKey(w), failure);
      break;
    }
  }
}

/** How far the zone keeps from a piece of new copper at most. */
function pourGapMm(
  board: BoardState,
  zone: EffectiveCopperZone,
  piece: PlacedCopper,
): number {
  const { resolver } = board.ctx;
  const gaps = [...piece.traces, ...piece.vias].map(
    (item) =>
      resolver.clearancePour(
        "pointsNm" in item ? "pourToTrace" : "pourToVia",
        zone.layer,
        zone.netId,
        { netId: piece.netId, pointMm: null, exposed: true },
      ).mm,
  );
  return Math.max(zone.clearanceMm ?? 0, ...gaps);
}

/** The piece of new copper on a layer with its edge nearest to a point. */
function nearestTo(
  placed: readonly PlacedCopper[],
  layer: PcbCopperLayerId,
  at: PcbPointMm,
): { piece: PlacedCopper; gapMm: number } | null {
  let best: PlacedCopper | null = null;
  let bestGap = Infinity;
  const x = at.x * NM;
  const y = at.y * NM;
  const offer = (p: PlacedCopper, gap: number): void => {
    if (gap >= bestGap) return;
    bestGap = gap;
    best = p;
  };
  for (const p of placed) {
    for (const t of p.traces) {
      if (t.layer !== layer) continue;
      for (let i = 1; i < t.pointsNm.length; i += 1) {
        const a = t.pointsNm[i - 1]!;
        const b = t.pointsNm[i]!;
        const d = segmentSegmentSq(x, y, x, y, a.x, a.y, b.x, b.y);
        offer(p, Math.sqrt(d) - (t.widthMm / 2) * NM);
      }
    }
    for (const v of p.vias) {
      const d = Math.hypot(v.centerMm.x - at.x, v.centerMm.y - at.y);
      offer(p, (d - v.diameterMm / 2) * NM);
    }
  }
  return best && { piece: best, gapMm: bestGap / NM };
}

/** One end of a lost join: a group of `after`, or all a zone had before. */
interface Side {
  group: number;
  zone?: string;
}

/** The two sides of a neck, on its own layer. */
interface NeckSides {
  neck: PcbPointMm;
  layer: PcbCopperLayerId;
  /** Narrower copper than this joins nothing. */
  widthMm: number;
}

/**
 * The cheapest way the two sides had to each other through the zone copper of
 * `before`: the strips of it that are gone now, and the new copper beside each.
 */
function closedWay(
  before: BoardState,
  after: BoardState,
  netId: string,
  ends: [Side, Side] | NeckSides,
  foreign: readonly PlacedCopper[],
): {
  blamed: PlacedCopper[];
  strips: Array<{ layer: PcbCopperLayerId; pointsMm: PcbPointMm[] }>;
} | null {
  const grid = Array.isArray(ends)
    ? mapGrid(before, MAP_STEP_MM, MAX_MAP_CELLS)
    : mapGrid(before, ends.widthMm / 3, MAX_NECK_MAP_CELLS);
  const { cells, width, height, layers } = grid;
  const nodes = cells * layers.length;
  const ground = new Uint8Array(nodes);
  const LOST = 1;
  const LEFT = 2;
  const links = new Uint8Array(cells);
  const paintIslands = (
    group: CopperGroup,
    paint: (n: number) => void,
    zone?: string,
  ): void => {
    for (const island of group.islands) {
      if (zone !== undefined && island.zone !== zone) continue;
      const base = layers.indexOf(island.layer) * cells;
      rasterInterior(
        grid,
        island.rings.map((r) => makeShape(r, 0, true)),
        (from, to) => {
          for (let n = base + from; n <= base + to; n += 1) paint(n);
        },
      );
    }
  };
  const paintItems = (
    group: CopperGroup,
    paint: (n: number, joins: number) => void,
  ): void => {
    const maskOf = (on: readonly PcbCopperLayerId[]): number =>
      on.reduce((m, l) => m | (1 << layers.indexOf(l)), 0);
    const spread = (mask: number) => (from: number, to: number) => {
      for (let c = from; c <= to; c += 1) {
        for (let l = 0; l < layers.length; l += 1) {
          if (mask & (1 << l)) paint(l * cells + c, mask);
        }
      }
    };
    for (const pad of group.pads) {
      rasterCopper(grid, padShape(pad), spread(maskOf(pad.layers)));
    }
    const vias = new Set(group.viaIds);
    for (const v of before.ctx.vias) {
      if (!vias.has(v.via.id)) continue;
      const shape = makeShape([v.center], v.radiusMm, false);
      rasterCopper(grid, shape, spread(maskOf(v.layers)));
    }
    const traces = new Set(group.traceIds);
    for (const t of before.ctx.traces) {
      if (!traces.has(t.id)) continue;
      for (let i = 1; i < t.pointsMm.length; i += 1) {
        const p = t.pointsMm[i - 1]!;
        const q = t.pointsMm[i]!;
        rasterCapsule(
          grid,
          p.x * NM,
          p.y * NM,
          q.x * NM,
          q.y * NM,
          Math.max(t.halfWidthMm * NM, grid.step * 0.75),
          spread(maskOf([t.layer])),
        );
      }
    }
  };
  for (const group of before.copperOf(netId).groups) {
    paintIslands(group, (n) => (ground[n] = LOST));
  }
  for (const group of after.copperOf(netId).groups) {
    paintIslands(group, (n) => {
      if (ground[n] === LOST) ground[n] = LEFT;
    });
  }
  for (const group of before.copperOf(netId).groups) {
    paintItems(group, (n, mask) => {
      ground[n] = LEFT;
      // One layer joins nothing: a pad on top and one below it are two items.
      if (mask & (mask - 1)) links[n % cells]! |= mask;
    });
  }

  const side = new Uint8Array(nodes);
  const claim = ({ group, zone }: Side, value: number): void => {
    const mark = (n: number): void => {
      if (side[n] === 0 && ground[n] !== 0) side[n] = value;
    };
    const copper = after.copperOf(netId).groups[group];
    if (copper) {
      paintIslands(copper, mark);
      paintItems(copper, mark);
    } else {
      for (const g of before.copperOf(netId).groups) {
        paintIslands(g, mark, zone);
      }
    }
  };
  if (Array.isArray(ends)) {
    claim(ends[0], 1);
    claim(ends[1], 2);
  } else {
    links.fill(0);
    const base = layers.indexOf(ends.layer) * cells;
    // Two sides joined by nothing but necks are two sides: copper of less than
    // the width joins nothing here, neither now nor before.
    const wideBefore = wideCells(grid, base, (n) => ground[n] !== 0);
    const wideNow = wideCells(grid, base, (n) => ground[n] === LEFT);
    for (let c = 0; c < cells; c += 1) {
      if (!wideBefore[c]) ground[base + c] = 0;
      else if (!wideNow[c]) ground[base + c] = LOST;
    }
    const rim: number[] = [];
    const { x: nx, y: ny } = ends.neck;
    rasterCapsule(
      grid,
      nx * NM,
      ny * NM,
      nx * NM,
      ny * NM,
      NECK_RIM_MM * NM,
      (from, to) => {
        for (let c = from; c <= to; c += 1) rim.push(base + c);
      },
    );
    let marked = false;
    for (const seed of rim) {
      if (ground[seed] !== LEFT || side[seed] !== 0) continue;
      const value = marked ? 2 : 1;
      marked = true;
      const queue = [seed];
      side[seed] = value;
      for (let n = queue.pop(); n !== undefined; n = queue.pop()) {
        const cell = n - base;
        const x = cell % width;
        for (let d = 0; d < 8; d += 1) {
          const nx = x + DIR_X[d]!;
          const next = n + DIR_X[d]! + DIR_Y[d]! * width;
          if (nx < 0 || nx >= width || next < base || next >= base + cells) {
            continue;
          }
          if (ground[next] !== LEFT || side[next] !== 0) continue;
          side[next] = value;
          queue.push(next);
        }
      }
    }
  }

  const cost = new Float32Array(nodes).fill(Infinity);
  const cameFrom = new Int32Array(nodes).fill(-1);
  const open = new MinHeap();
  for (let n = 0; n < nodes; n += 1) {
    if (side[n] !== 1) continue;
    cost[n] = 0;
    open.push(0, n);
  }
  const closed = new Uint8Array(nodes);
  let end = -1;
  while (open.size > 0) {
    const n = open.pop();
    if (closed[n]) continue;
    closed[n] = 1;
    if (side[n] === 2) {
      end = n;
      break;
    }
    const l = Math.floor(n / cells);
    const cell = n - l * cells;
    const y = Math.floor(cell / width);
    const x = cell - y * width;
    const reach = (next: number, step: number): void => {
      if (ground[next] === 0 || closed[next]) return;
      const total = Math.fround(
        cost[n]! + step * (ground[next] === LOST ? LOST_FACTOR : 1),
      );
      if (total >= cost[next]!) return;
      cost[next] = total;
      cameFrom[next] = n;
      open.push(total, next);
    };
    for (let d = 0; d < 8; d += 1) {
      const nx = x + DIR_X[d]!;
      const ny = y + DIR_Y[d]!;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      reach(n + DIR_X[d]! + DIR_Y[d]! * width, d & 1 ? Math.SQRT2 : 1);
    }
    for (let other = 0; other < layers.length; other += 1) {
      if (other !== l && links[cell]! & (1 << other) && links[cell]! & (1 << l))
        reach(other * cells + cell, 1);
    }
  }
  const path: number[] = [];
  for (let n = end; n >= 0; n = cameFrom[n]!) path.push(n);
  const blamed = new Set<PlacedCopper>();
  const strips: Array<{ layer: PcbCopperLayerId; pointsMm: PcbPointMm[] }> = [];
  const pointMm = (n: number): PcbPointMm => {
    const p = nodePoint(grid, n);
    return { x: p.x / NM, y: p.y / NM };
  };
  for (let i = 0; i < path.length; ) {
    const layer = Math.floor(path[i]! / cells);
    const isLost = (n: number | undefined): boolean =>
      n !== undefined && ground[n] === LOST && Math.floor(n / cells) === layer;
    let j = i;
    while (isLost(path[j])) j += 1;
    if (j === i) {
      i += 1;
      continue;
    }
    // A strip has to reach into the copper on both sides of it.
    const strip = path.slice(Math.max(0, i - 2), j + 2);
    const name = layers[layer]!;
    strips.push({
      layer: name,
      pointsMm: strip
        .filter((n) => Math.floor(n / cells) === layer)
        .map(pointMm),
    });
    const votes = new Map<PlacedCopper, number>();
    for (const n of path.slice(i, j)) {
      const p = nearestTo(foreign, name, pointMm(n))?.piece;
      if (p) votes.set(p, (votes.get(p) ?? 0) + 1);
    }
    const [most] = [...votes].sort((p, q) => q[1] - p[1]);
    if (most) blamed.add(most[0]);
    i = j;
  }
  return { blamed: [...blamed], strips };
}

/** Cells of one layer whose eight neighbours are copper as well. */
function wideCells(
  grid: RouteGrid,
  base: number,
  isCopper: (n: number) => boolean,
): Uint8Array {
  const { cells, width, height } = grid;
  const wide = new Uint8Array(cells);
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const c = y * width + x;
      let all = isCopper(base + c);
      for (let d = 0; all && d < 8; d += 1) {
        all = isCopper(base + c + DIR_X[d]! + DIR_Y[d]! * width);
      }
      if (all) wide[c] = 1;
    }
  }
  return wide;
}

/** A plain map of the board: here only what lies beside what matters. */
function mapGrid(
  board: BoardState,
  stepMm: number,
  maxCells: number,
): RouteGrid {
  const { bounds } = board.ctx.boardRegion;
  const w = (bounds.maxX - bounds.minX) * NM;
  const h = (bounds.maxY - bounds.minY) * NM;
  const step = Math.ceil(Math.max(stepMm * NM, Math.sqrt((w * h) / maxCells)));
  const width = Math.floor(w / step) + 1;
  const height = Math.floor(h / step) + 1;
  return {
    step,
    originX: Math.round(bounds.minX * NM),
    originY: Math.round(bounds.minY * NM),
    width,
    height,
    cells: width * height,
    layers: board.layers,
  };
}
