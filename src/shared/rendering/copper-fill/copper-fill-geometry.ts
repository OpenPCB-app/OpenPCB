// The ONE copper-pour kernel (docs/pcb-hardening/04-copper-pour-contract.md).
//
// Nothing here re-derives copper: pad / via / trace geometry, resolved layers
// and the invalidity flags come from `buildCopperRecords` (S1), the board
// region from `buildBoardRegion` (S2), and every zone parameter from
// `pourParamsForZone` (S3a). The kernel owns exactly one thing — which copper a
// zone produces — and reports whether it could answer at all (§8).
//
// Backend-safe: no `three` import lives under copper-fill/ except
// `copper-fill-shapes.ts`, which is the canvas / 3D view onto this result.

import type { PathD, PathsD } from "clipper2-ts";
import type {
  PcbBoardCutout,
  PcbBoardOutline,
  PcbCopperLayerId,
  PcbLayerCount,
  PcbZoneIslandRemoval,
  PcbZonePadConnection,
  PcbFreeHole,
  PcbFreePad,
  PcbPlacedPart,
  PcbPointMm,
  PcbTrace,
  PcbVia,
} from "../../../sdks";
import {
  DEGENERATE_AREA_MM2,
  ensureCcwRing,
  ringSignedArea,
} from "../../pcb-geometry/ring-utils";
import { pointInPolygon } from "../../pcb-geometry/pcb-clearance-geometry";
import { ringsOverlapPositiveArea } from "../../pcb-geometry/area-overlap";
import {
  buildBoardRegion,
  type BoardRegion,
} from "../../pcb-geometry/board-region";
import {
  buildCopperRecords,
  type CopperRecords,
  type PadCopperRecord,
} from "../../pcb-connectivity/copper-records";
import {
  freePadItemKey,
  padItemKey,
  traceItemKey,
  viaItemKey,
} from "../../pcb-connectivity/copper-items";
import { copperDrcItems } from "../../pcb-connectivity/copper-drc-items";
import {
  buildEffectiveNets,
  type EffectiveNetItem,
} from "../../pcb-connectivity/effective-nets";

import {
  collectDrills,
  drillSlotCenterline,
  footprintPadDrill,
  freeHoleDrill,
  freePadDrill,
  type DrillInstance,
} from "../pcb/pcb-drills";
import { placementPads } from "../../pcb-geometry/pad-geometry";
import { indexRings } from "../../pcb-geometry/region-index";
import {
  boundsMeet,
  boundsOfPoints,
  ringStrictlyInside,
} from "../../pcb-geometry/region-rings";
import type { RingBounds } from "../../pcb-geometry/pad-outline";
import { segmentToSegmentDistance } from "../../pcb-geometry/pcb-trace-geometry";
import {
  buildDiscRing,
  buildThermalSpokes,
  buildTraceMaskPolygons,
  buildTraceSegmentStadium,
  isSameNetAsPour,
  type ClipperPolygon,
  type ClipperRing,
  type ThermalSpoke,
} from "./copper-fill-trace-geometry";
import {
  ARC_TOLERANCE_MM,
  type CopperIsland,
  difference,
  intersection,
  multiPolyToPathsD,
  offsetChamfer,
  offsetRound,
  polyToPathsD,
  PRECISION,
  splitIslands,
  union,
} from "./copper-geometry-kernel";
import { ContentCache } from "./content-cache";
import { islandMemberKeys, type IslandMemberCandidate } from "./island-members";
import {
  islandThermalSpokes,
  type ThermalPad,
  type ThermalSpokes,
} from "./thermal-spokes";

// Minimum disconnected pour-island area below which the island is pruned
// (KiCad `min_island_area`). Connected islands are always kept.
const DEFAULT_MIN_POUR_ISLAND_AREA_MM2 = 1.0;
// Minimum copper width — necks thinner than this are removed by the min-width
// open. Sourced from `designRules.minimums.traceWidthMm` at the call site.
const DEFAULT_MIN_COPPER_THICKNESS_MM = 0.2;
// Thermal-relief defaults (IPC-2221: 2–4 spokes, 0.2–0.5 mm). Applied only when
// `padConnection` is `"thermal"` or `"thruHoleThermal"` (drilled pads only);
// the default `"solid"` floods same-net pads.
export const DEFAULT_THERMAL_SPOKE_WIDTH_MM = 0.4;
export const DEFAULT_THERMAL_RELIEF_GAP_MM = 0.4;
const DEFAULT_THERMAL_SPOKE_COUNT = 4;
// PAD-LOCAL angle of the first spoke (contract §6): 90° puts the four spokes on
// the edge midpoints of a rect / roundrect / oval pad instead of its corners.
const DEFAULT_THERMAL_SPOKE_ANGLE_DEG = 90;
// A round pad has no edges; between the pads of a row its diagonals stay free.
const ROUND_PAD_THERMAL_SPOKE_ANGLE_DEG = 45;
// Slight under-erosion so the chamfer-deflate/round-inflate min-width pass never
// quite reaches the clearance boundary before the re-clip.
const MIN_THICKNESS_EPS_MM = 0.001;
// Polygonal-offset compensation for every round offset (halo, extent inset,
// zone exclusion). The offset's arc chords lie inside the ideal Minkowski
// offset (≤ARC_TOLERANCE_MM), so a bare `clearance` offset can under-cut the
// true clearance by ~2× the arc error at edge midpoints (contract §1).
const CLEARANCE_SAFETY_EPS_MM = 2 * ARC_TOLERANCE_MM;
/**
 * One output-grid step (mm): the kernel quantises results to `PRECISION`
 * decimals, so every FORBIDDEN region (halo, zone hole, zone exclusion,
 * keepout) is inflated by this much before it is subtracted and every ALLOWED
 * outer ring is deflated by it before it clips — nearest-grid rounding moves a
 * vertex by at most q/√2 < q (contract §3.2).
 */
const OUTPUT_GRID_STEP_MM = 10 ** -PRECISION;
const OUTPUT_GRID_SCALE = 10 ** PRECISION;
/**
 * Extra inset for a board region the S2 builder could only flatten unbiased
 * (`fallbacks`): the unbiased chord error and the offset's own chord error plus
 * one output rounding do not fit inside one `ε` (contract §3.1).
 */
const REGION_FALLBACK_EPS_MM = 0.01;

// --- Failure contract (§3, §8) ----------------------------------------------

/**
 * The pour cannot answer. Thrown for the two collapses a clipper op reports as
 * an ordinary empty set but which cannot happen geometrically: a union of
 * positive-area inputs, and a positive dilation of a non-empty set. An erosion
 * or a difference emptying a set is a legitimate result and never throws.
 */
class PourFailure extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "PourFailure";
  }
}

/** Union that cannot legitimately empty a non-empty input set. */
function unionOrFail(what: string, ...groups: PathsD[]): PathsD {
  const merged = union(...groups);
  if (merged.length === 0 && groups.some((group) => group.length > 0)) {
    throw new PourFailure(`${what} union collapsed`);
  }
  return merged;
}

/**
 * How far a forbidden region grows before it is subtracted: the clearance, the
 * round offset's own chord compensation `ε` (only when there IS an offset to
 * compensate — a zero clearance subtracts the exact shape), and one output grid
 * step so nearest-grid rounding can never land inside it (§3.2, §5).
 */
function forbiddenDeltaMm(clearanceMm: number): number {
  // A NaN / Infinite clearance must not silently degrade to "no gap": every
  // numeric guard below reads `NaN > 0` as false, which would pour a
  // different-net obstacle un-clearanced. Fail the pour instead (§3).
  if (!Number.isFinite(clearanceMm))
    throw new PourFailure("clearance is not a finite number");
  const c = Math.max(0, clearanceMm);
  return (c > 0 ? c + CLEARANCE_SAFETY_EPS_MM : 0) + OUTPUT_GRID_STEP_MM;
}

/** Positive dilation that cannot legitimately empty a non-empty input set. */
function dilateOrFail(paths: PathsD, deltaMm: number, what: string): PathsD {
  if (paths.length === 0 || deltaMm <= 0) return paths;
  const grown = offsetRound(paths, deltaMm);
  if (grown.length === 0) throw new PourFailure(`${what} dilation collapsed`);
  return grown;
}

// --- Bare copper classification (contract §4) --------------------------------

/** Resolved thermal-relief geometry (mm). Null ⇒ solid same-net flood. */
export interface ThermalConfig {
  spokeWidthMm: number;
  gapMm: number;
  spokeCount: number;
  /** Pad-LOCAL angle of the first spoke (deg); absent = by the pad's shape. */
  angleDeg?: number;
}

/** `padConnection` for ONE pad, after `"thruHoleThermal"` is resolved. */
export type ResolvedPadConnection = "solid" | "thermal" | "none";

/**
 * Resolve `padConnection` for one same-net pad (contract §4).
 * `"thruHoleThermal"` is `"thermal"` for a drilled (through-hole) pad and
 * `"solid"` for an undrilled (SMD) one, as KiCad's `thru_hole_only`. `"none"`
 * means the pad is treated as DIFFERENT-net copper: it leaves the same-net set
 * entirely — no member, a full clearance halo. An absent override keeps
 * `"solid"`.
 */
export function resolvePadConnection(
  connection: PcbZonePadConnection | undefined,
  drilled: boolean,
): ResolvedPadConnection {
  switch (connection) {
    case "none":
      return "none";
    case "thermal":
      return "thermal";
    case "thruHoleThermal":
      return drilled ? "thermal" : "solid";
    default:
      return "solid";
  }
}

/** Copper or a hole as the few numbers its polygon is drawn from. */
type PourShape =
  | { ring: ClipperRing }
  | { disc: { center: PcbPointMm; radiusMm: number } }
  | { segment: { a: PcbPointMm; b: PcbPointMm; halfWidthMm: number } };

/**
 * Circumscribed where it is round: neither the halo of a sampled barrel or
 * trace cap nor a sampled hole may ever be short (§4, §5). Null when nothing is
 * left to draw.
 */
function shapeRing(shape: PourShape): ClipperRing | null {
  if ("ring" in shape) return shape.ring;
  if ("disc" in shape) {
    const { center, radiusMm } = shape.disc;
    return buildDiscRing(center, radiusMm, undefined, true);
  }
  const { a, b, halfWidthMm } = shape.segment;
  return buildTraceSegmentStadium(a, b, halfWidthMm, undefined, true);
}

/** One different-net obstacle plus the clearance ITS net resolves to (§5). */
interface ObstacleCopper {
  clearanceMm: number;
  shape: PourShape;
}

/** Same-net copper under its connectivity item key (`copper-items.ts`). */
type PourMember = PourShape &
  Pick<IslandMemberCandidate, "key" | "pad" | "rounded"> & {
    /** The exact circle of a round pad. */
    round?: { center: PcbPointMm; radiusMm: number };
  };

function memberCandidate(member: PourMember): IslandMemberCandidate[] {
  const ring = shapeRing(member);
  if (!ring) return [];
  const { key, pad, rounded } = member;
  const disc = "disc" in member ? member.disc : member.round;
  return [
    {
      key,
      poly: [ring],
      ...(pad ? { pad } : {}),
      ...(disc ? { disc } : {}),
      ...(rounded ? { rounded } : {}),
      ...("segment" in member ? { segment: member.segment } : {}),
    },
  ];
}

interface BareCopper {
  /** Different-net / unknown-net / layer-invalid copper on this layer. */
  diffNet: ObstacleCopper[];
  /**
   * All same-net bare copper, for island membership. A trace contributes one
   * entry per segment, so keys repeat — membership dedupes.
   */
  members: PourMember[];
  /** Same-net pads that join the pour through thermal spokes only. */
  relieved: RelievedPad[];
}

interface RelievedPad {
  key: string;
  ring: ClipperRing;
  center: PcbPointMm;
  rotationDeg: number;
  mirrored: boolean;
  /** Pad-LOCAL angle of the first spoke (deg). */
  angleDeg: number;
}

interface ThermalReliefs {
  /**
   * Exact knockout, no clearance halo: the relief gap ring around each pad with
   * the spoke bridges carved out. Subtracted from the pour so it reconnects to
   * the pad only through the spokes.
   */
  knockout: PathsD;
  /** The pads behind that knockout, by item key. */
  pads: Map<string, ThermalPad>;
}

/**
 * One different-net obstacle the fill must clear, at the point its area-scope
 * membership is judged (rule-semantics contract §6): a pad's or via's centre,
 * a trace SEGMENT's midpoint. The `kind` picks the `pourToTrace` /
 * `pourToPad` / `pourToVia` pair kind the clearance resolves under.
 */
export interface CopperFillObstacle {
  kind: "trace" | "pad" | "via";
  netId: string | null;
  /**
   * The net the DRC pair judge will judge this copper AS (electrical contract
   * 13 §4.2): unassigned copper that TOUCHES a conductor is an extension of it,
   * so a halo built on its original null net would be narrower than the verdict
   * — the one way the fill's "carves at least what DRC requires" claim breaks.
   * Equal to `netId` for every item that carries one.
   */
  tierNetId: string | null;
  pointMm: PcbPointMm;
}

interface BareCopperInput {
  layer: PcbCopperLayerId;
  layerCount: PcbLayerCount;
  records: CopperRecords;
  pourNetId: string | null;
  thermal: ThermalConfig | null;
  padConnection: PcbZonePadConnection | undefined;
  /** Ids of `std` free pads — drilled by definition, whatever `drillMm` says. */
  stdFreePadIds: ReadonlySet<string>;
  /** `max(zone clearance, resolved pour clearance)` for one obstacle (§6). */
  obstacleClearanceMm: (item: CopperFillObstacle) => number;
}

function pointsToPathD(points: ReadonlyArray<PcbPointMm>): PathD {
  return points.map((p) => ({ x: p.x, y: p.y }));
}

function ringToClipperRing(points: ReadonlyArray<PcbPointMm>): ClipperRing {
  return points.map((p): [number, number] => [p.x, p.y]);
}

/** Degenerate copper is not copper (S1 §2) — it may never reach the pour. */
function padRecordHasCopper(record: PadCopperRecord): boolean {
  return record.ring.length >= 3 && Math.abs(ringSignedArea(record.ring)) > 0;
}

/** The item key of a pad record — footprint shape or free pad. */
function padRecordKey(record: PadCopperRecord): string {
  return record.anchor.kind === "pad"
    ? padItemKey(
        record.anchor.placementId,
        record.anchor.padNumber,
        record.occurrence,
      )
    : freePadItemKey(record.anchor.freePadId);
}

/** Max distance from `center` to any vertex of `ring` (mm). */
function ringRadius(ring: ClipperRing, center: PcbPointMm): number {
  let r = 0;
  for (const [x, y] of ring)
    r = Math.max(r, Math.hypot(x - center.x, y - center.y));
  return r;
}

/** Signed area of a clipper-tuple ring (>0 ⇒ counter-clockwise). */
function tupleRingSignedArea(ring: ClipperRing): number {
  let a = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const p = ring[i]!;
    const q = ring[(i + 1) % ring.length]!;
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

/** Normalize a clipper-tuple ring to counter-clockwise (positive) winding. */
function toCcw(ring: ClipperRing): ClipperRing {
  return tupleRingSignedArea(ring) < 0 ? [...ring].reverse() : ring;
}

interface ThermalRelief {
  center: PcbPointMm;
  /** The pad grown by the relief gap. */
  around: PathsD;
  /** `around` without the pad copper and its spokes. */
  gap: PathsD;
  spokes: ThermalSpoke[];
}

/**
 * Thermal relief of one same-net pad: the relief gap (pad inflated by
 * `gap`) minus the pad copper and the spoke bridges, so subtracting it leaves a
 * gap ring crossed by `spokeCount` necks.
 *
 * Spokes are laid out in the PAD-LOCAL frame — `angleDeg` is measured from the
 * pad's own x-axis and rotated by `rotationDeg`, the pad's world rotation
 * (contract §6). A fixed world angle aimed the spokes at the corners of a
 * rotated rect / oval pad and could leave it unbridged.
 *
 *
 * Winding MUST be normalized to CCW: `buildTraceSegmentStadium` (spokes) yields
 * clockwise rings and a mirrored (B.Cu) pad ring flips sign — mixing windings
 * under the kernel's NonZero union cancels the overlap into spurious holes, so
 * the spokes would get subtracted instead of bridging the gap.
 *
 * NEVER catches: a lost knockout floods the pad solid, which silently defeats
 * the relief. Any boolean failure fails the whole pour instead (§3, §8).
 */
function buildThermalRelief(
  worldRing: ClipperRing,
  center: PcbPointMm,
  rotationDeg: number,
  mirrored: boolean,
  thermal: ThermalConfig,
  angleDeg: number,
): ThermalRelief {
  // A mirrored (bottom-side) pad's local frame is reflected: its first spoke
  // sits at `180° − angle` in the reflected frame (R1 finding 6), which the
  // default 90° maps onto itself.
  const localAngleDeg = mirrored ? 180 - angleDeg : angleDeg;
  const padCcw = toCcw(worldRing);
  const padPaths = polyToPathsD([padCcw]);
  const padInflated = dilateOrFail(
    padPaths,
    thermal.gapMm,
    "thermal relief gap",
  );
  const outerRadius =
    ringRadius(padCcw, center) + thermal.gapMm + thermal.spokeWidthMm;
  const spokes = buildThermalSpokes(
    center,
    outerRadius,
    thermal.spokeWidthMm,
    thermal.spokeCount,
    localAngleDeg + rotationDeg,
  ).map((spoke) => ({ ...spoke, poly: spoke.poly.map(toCcw) }));
  const carve = unionOrFail(
    "thermal spoke",
    padPaths,
    multiPolyToPathsD(spokes.map(({ poly }) => poly)),
  );
  return {
    center,
    around: padInflated,
    gap: difference(padInflated, carve),
    spokes,
  };
}

/**
 * The relief gaps of all pads together. At a fine pitch they overlap, and there
 * the gap of one pad must not cut a spoke of the next: a spoke stays whole when
 * its end is in the pour, in another pad or on another spoke. One that ends in
 * the gap of another pad leads nowhere and is cut.
 */
function thermalKnockout(reliefs: readonly ThermalRelief[]): PathsD {
  const boxes = reliefs.map(({ around }) => boundsOfPoints(around.flat()));
  const kept = reliefs.flatMap(({ center, around, spokes }, i) => {
    const near = reliefs.filter(
      (_, j) => j !== i && boundsMeet(boxes[i]!, boxes[j]!, 0),
    );
    if (near.length === 0) return [];
    return spokes.flatMap(({ poly, direction: d }) => {
      const spoke = intersection(around, polyToPathsD(poly));
      const reach = Math.max(
        ...spoke
          .flat()
          .map((p) => (p.x - center.x) * d.x + (p.y - center.y) * d.y),
      );
      const end = { x: center.x + d.x * reach, y: center.y + d.y * reach };
      const isCut = near.some(({ gap }) =>
        gap.reduce((inside, ring) => inside !== pointInPolygon(end, ring), false),
      );
      return isCut ? [] : spoke;
    });
  });
  return difference(
    reliefs.flatMap(({ gap }) => gap),
    kept,
  );
}

/** Tier net per record, in `records.traces` / `.pads` / `.vias` order. */
interface PourTierNets {
  traces: ReadonlyArray<string | null>;
  pads: ReadonlyArray<string | null>;
  vias: ReadonlyArray<string | null>;
}

/**
 * Memoised on the RECORDS (13 §3.2 a): the map is a function of the copper
 * alone, and a multi-layer board fills one zone per layer from one record set —
 * so the DRC run, which hands the kernel its own records, pays for the contact
 * walk once instead of once per zone.
 */
const TIER_NET_CACHE = new WeakMap<CopperRecords, PourTierNets>();

/**
 * Effective nets for this fill's copper. Outside the DRC context there is no
 * grid, so the kernel's own BOUNDS SCAN over the null items serves as the
 * candidate finder — the exact contact predicate underneath is the same one,
 * so the components it finds are the same (13 §4.1).
 */
function pourTierNets(
  records: CopperRecords,
  layerCount: PcbLayerCount,
): PourTierNets {
  const cached = TIER_NET_CACHE.get(records);
  if (cached) return cached;
  const items = copperDrcItems(
    records,
    new Set(records.validCopperLayers),
    layerCount,
  );
  const nets = buildEffectiveNets(items);
  const tier = (
    list: readonly EffectiveNetItem[],
  ): Array<string | null> =>
    list.map((item) => nets.effectiveNetOf.get(item) ?? item.netId);
  const out: PourTierNets = {
    traces: tier(items.traces),
    pads: tier(items.pads),
    vias: tier(items.vias),
  };
  TIER_NET_CACHE.set(records, out);
  return out;
}

/**
 * Classify every copper record against this layer and pour net (contract §4).
 * A record off the layer is ignored; a record whose declared layer or via span
 * is invalid is a different-net obstacle on EVERY layer — its true position is
 * unknown, so it may neither merge nor be flooded.
 */
function collectBareCopper(input: BareCopperInput): BareCopper {
  const { layer, records, pourNetId, thermal, padConnection } = input;
  // ONE effective-net map per fill input (13 §3.2 a) — the same pure kernel the
  // DRC context runs, so every pour (DRC, canvas, 3D, export, snapshot) carves
  // the copper the judge measures.
  const tiers = pourTierNets(records, input.layerCount);
  const diffNet: ObstacleCopper[] = [];
  const members: PourMember[] = [];
  const relieved: RelievedPad[] = [];
  const pushObstacle = (
    kind: CopperFillObstacle["kind"],
    netId: string | null,
    tierNetId: string | null,
    pointMm: PcbPointMm,
    shape: PourShape,
  ): void => {
    diffNet.push({
      clearanceMm: input.obstacleClearanceMm({ kind, netId, tierNetId, pointMm }),
      shape,
    });
  };

  for (let pi = 0; pi < records.pads.length; pi += 1) {
    const record = records.pads[pi]!;
    const tierNetId = tiers.pads[pi]!;
    if (!padRecordHasCopper(record)) continue;
    const onLayer = record.resolvedLayers.includes(layer);
    if (!onLayer && !record.declaredLayerInvalid) continue;
    const ring = ringToClipperRing(record.ring);
    if (record.declaredLayerInvalid) {
      pushObstacle("pad", record.netId, tierNetId, record.center, { ring });
      continue;
    }
    // A `std` free pad is drilled by definition (S3a) whatever `drillMm` says.
    const drilled =
      record.drillMm > 0 ||
      (record.anchor.kind === "freePad" &&
        input.stdFreePadIds.has(record.anchor.freePadId));
    // An UNPLATED pad's copper ring is MECHANICAL (manufacturability contract
    // 10 §2.4): the connectivity kernel keys such a record PER LAYER and gives
    // every one of those items a NULL net, so no graph component can ever
    // contain it — two rings of one unplated hole are not even each other's
    // node. A ring the graph can never join must not anchor a pour or be
    // joined by one: it takes the pour's ordinary clearance halo, never a
    // thermal knockout and never a membership key. `padNets` may still bind it
    // to a net (a numbered `np_thru_hole` pad); that is the design error
    // `NPTH_PAD_NET` reports, not a licence to weld the pour to it.
    const mode: ResolvedPadConnection =
      record.plated && isSameNetAsPour(record.netId, pourNetId)
        ? resolvePadConnection(padConnection, drilled)
        : "none";
    if (mode === "none") {
      pushObstacle("pad", record.netId, tierNetId, record.center, { ring });
      continue;
    }
    const key = padRecordKey(record);
    members.push({
      key,
      ring,
      pad: true,
      ...(record.disc ? { round: record.disc } : { rounded: record.rounded }),
    });
    if (thermal && mode === "thermal") {
      relieved.push({
        key,
        ring,
        center: record.center,
        rotationDeg: record.rotationDeg,
        mirrored: record.mirrored,
        angleDeg:
          thermal.angleDeg ??
          (record.disc
            ? ROUND_PAD_THERMAL_SPOKE_ANGLE_DEG
            : DEFAULT_THERMAL_SPOKE_ANGLE_DEG),
      });
    }
  }

  for (let ti = 0; ti < records.traces.length; ti += 1) {
    const record = records.traces[ti]!;
    if (record.layer !== layer) continue;
    // MERGING is decided on the ORIGINAL net, exactly as before S13: the tier
    // net widens a halo, it never welds a pour to copper the connectivity
    // kernel does not join.
    const same = isSameNetAsPour(record.netId, pourNetId);
    const { pointsMm, halfWidthMm } = record;
    if (halfWidthMm <= 0) continue;
    for (let i = 1; i < pointsMm.length; i += 1) {
      const a = pointsMm[i - 1]!;
      const b = pointsMm[i]!;
      const segment = { a, b, halfWidthMm };
      if (same) members.push({ key: traceItemKey(record.id), segment });
      else
        // The segment MIDPOINT is the evaluation point of this obstacle's area
        // membership (rule-semantics §6): one resolution per segment, so a
        // polyline that leaves an area is cleared per segment, not as a whole.
        pushObstacle(
          "trace",
          record.netId,
          tiers.traces[ti]!,
          { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
          { segment },
        );
    }
  }

  for (let vi = 0; vi < records.vias.length; vi += 1) {
    const record = records.vias[vi]!;
    if (!(record.radiusMm > 0)) continue;
    const onLayer = record.span.includes(layer);
    if (!onLayer && !record.layerSpanInvalid) continue;
    const disc = { center: record.center, radiusMm: record.radiusMm };
    if (record.layerSpanInvalid || !isSameNetAsPour(record.netId, pourNetId)) {
      pushObstacle("via", record.netId, tiers.vias[vi]!, record.center, { disc });
      continue;
    }
    members.push({ key: viaItemKey(record.via.id), disc });
  }

  return { diffNet, members, relieved };
}

function buildThermalReliefs(
  relieved: ReadonlyArray<RelievedPad>,
  thermal: ThermalConfig | undefined,
): ThermalReliefs {
  const reliefs: ThermalRelief[] = [];
  const pads: ThermalReliefs["pads"] = new Map();
  if (!thermal) return { knockout: [], pads };
  for (const { key, ring, center, rotationDeg, mirrored, angleDeg } of relieved) {
    reliefs.push(
      buildThermalRelief(ring, center, rotationDeg, mirrored, thermal, angleDeg),
    );
    const [midGapRing] = dilateOrFail(
      polyToPathsD([toCcw(ring)]),
      thermal.gapMm / 2,
      "thermal relief gap",
    );
    if (thermal.gapMm > 0 && midGapRing) pads.set(key, { key, midGapRing });
  }
  return { knockout: thermalKnockout(reliefs), pads };
}

/**
 * One drill aperture: the disc of a round hole, or — when the drill is oblong —
 * the stadium of its centreline. A slot is ROUTED from cap centre to cap
 * centre, so clearing only the central disc leaves pour copper over the metal
 * the fab removes.
 */
function drillAperture({ centerMm, radiusMm, slot }: DrillInstance): PourShape {
  const segment = slot && { a: slot.a, b: slot.b, halfWidthMm: slot.widthMm / 2 };
  return segment && shapeRing({ segment })
    ? { segment }
    : { disc: { center: centerMm, radiusMm } };
}

function aperturePolygons(shapes: ReadonlyArray<PourShape>): ClipperPolygon[] {
  return shapes.flatMap((shape) => {
    const ring = shapeRing(shape);
    return ring ? [[toCcw(ring)]] : [];
  });
}

/** Drill apertures (real holes) as bare shapes — subtracted from every layer. */
function collectApertures(
  vias: ReadonlyArray<PcbVia>,
  placements: ReadonlyArray<PcbPlacedPart>,
  freeHoles: ReadonlyArray<PcbFreeHole>,
  freePads: ReadonlyArray<PcbFreePad>,
): PourShape[] {
  return collectDrills(vias, placements, freeHoles, freePads).map(drillAperture);
}

/**
 * Non-plated holes: mechanical mounting/tooling holes plus every free pad whose
 * drill is NOT plated — which is every type but `std`, not just `hole`. An
 * `smd` or `conn` pad that carries a drill reaches the fab as a non-plated hit
 * (the ONE derivation, `freePadDrill`), so the pour has to clear its wall too.
 *
 * Unlike plated vias/PTH pads — whose copper plates right to the barrel — a NPTH
 * needs a hole-to-copper clearance ring so the pour doesn't touch the bare
 * drilled edge. Returned as bare shapes (disc, or stadium for a routed slot);
 * the caller round-inflates them by `copperToHoleMm` (§5). (Plated apertures
 * stay exact via `collectApertures`.)
 */
function collectNonPlatedApertures(
  freeHoles: ReadonlyArray<PcbFreeHole>,
  freePads: ReadonlyArray<PcbFreePad>,
  placements: ReadonlyArray<PcbPlacedPart>,
): PourShape[] {
  const out: PourShape[] = [];
  for (const hole of freeHoles) {
    const drill = freeHoleDrill(hole);
    if (!drill) continue;
    out.push(
      drillAperture({
        centerMm: drill.centerMm,
        radiusMm: drill.drillMm / 2,
        ...(drill.slot ? { slot: drill.slot } : {}),
      }),
    );
  }
  for (const pad of freePads) {
    const drill = freePadDrill(pad);
    if (!drill || drill.plated) continue;
    out.push(
      drillAperture({
        centerMm: pad.centerMm,
        radiusMm: drill.drillMm / 2,
        ...(drill.slot ? { slot: drill.slot } : {}),
      }),
    );
  }
  // Footprint pads carry non-plated drills too (`np_thru_hole`, mounting
  // holes): the ONE derivation (`footprintPadDrill`, manufacturability
  // contract 10 §1.1) so the pour clears a mounting hole's bare wall exactly
  // as it clears a free hole's. The plated apertures — the bare holes
  // themselves — already come through `collectApertures` -> `collectDrills`,
  // which is slot-aware.
  for (const placement of placements) {
    for (const pad of placementPads(placement)) {
      const drill = footprintPadDrill(pad, placement);
      if (!drill || drill.plated) continue;
      out.push(
        drillAperture({
          centerMm: drill.centerMm,
          radiusMm: drill.drillMm / 2,
          ...(drill.slot ? { slot: drill.slot } : {}),
        }),
      );
    }
  }
  return out;
}

// --- Extent (contract §3.1–§3.4) --------------------------------------------

/** The board region as one polygon-with-holes: outer CCW, cutouts CW. */
function regionPaths(region: BoardRegion): PathsD {
  // No usable outer ring ⇒ no board: emitting the cutouts alone would hand the
  // offset a set of clockwise rings and pour their complement.
  if (region.outer.length < 3) return [];
  const paths: PathsD = [pointsToPathD(ensureCcwRing(region.outer))];
  for (const hole of region.holes) {
    if (hole.length < 3) continue;
    paths.push(pointsToPathD(ensureCcwRing(hole)).reverse());
  }
  return paths;
}

/**
 * `Extent₀ = offset(R_poly, −(e + ε))` (contract §3.1) — ONE round offset over
 * the whole polygon-with-holes, so the outer ring shrinks and every cutout ring
 * grows. `R_poly ⊆ R_true` and the offset over-clears by `ε`, so no copper ends
 * up closer than `e` to a true board edge or cutout. An erosion that empties a
 * tiny board is a legitimate geometric answer, not a failure (§8).
 */
function buildExtent(
  region: BoardRegion,
  edgeMm: number,
  extraInsetMm: number,
): PathsD {
  const paths = regionPaths(region);
  if (paths.length === 0) return paths;
  // Even at a zero edge rule the copper stays one output-grid step inside the
  // board: nearest-grid rounding of the region's own boundary would otherwise
  // put copper up to q/√2 outside the true edge (Astra S5 run 2 #9, §3.2).
  const inset =
    (edgeMm > 0 ? edgeMm + CLEARANCE_SAFETY_EPS_MM : 0) +
    extraInsetMm +
    OUTPUT_GRID_STEP_MM;
  return offsetRound(paths, -inset);
}

/**
 * `Extent₁ = Extent₀ ∩ (int(P_Z) − ∪ int(H_i))` (contract §3.2). The zone's own
 * outline carries NO clearance — copper reaches the drawn line — so the only
 * adjustment is the conservative quantisation: the allowed outer ring is
 * deflated by one grid step, the forbidden holes inflated by one.
 */
function clipToZone(
  extent: PathsD,
  clipPolygonMm: ReadonlyArray<PcbPointMm> | undefined,
  clipHolesMm: ReadonlyArray<ReadonlyArray<PcbPointMm>> | undefined,
): PathsD {
  if (extent.length === 0) return extent;
  const holeRings = (clipHolesMm ?? []).filter((ring) => ring.length >= 3);
  // Holes are subtracted even without an outer ring: dropping them would pour
  // MORE copper than was drawn, which is the one direction that is never safe.
  const holes =
    holeRings.length === 0
      ? []
      : dilateOrFail(
          unionOrFail(
            "zone hole",
            holeRings.map((ring) => pointsToPathD(ensureCcwRing(ring))),
          ),
          OUTPUT_GRID_STEP_MM,
          "zone hole",
        );
  if (!clipPolygonMm || clipPolygonMm.length < 3)
    return difference(extent, holes);
  const outer = offsetRound(
    [pointsToPathD(ensureCcwRing(clipPolygonMm))],
    -OUTPUT_GRID_STEP_MM,
  );
  return intersection(extent, difference(outer, holes));
}

/**
 * `Extent₂ = Extent₁ − ∪ offset(P_{Z'}, c_{ZZ'} + ε)` (contract §3.3): every
 * other effective zone of a different net whose priority is not below this
 * one's carves this fill, computed from the immutable zone POLYGONS so the
 * result never depends on evaluation order. Fail-closed: a non-empty exclusion
 * set that offsets or unions away fails the pour rather than pouring into a
 * neighbour's copper.
 */
function subtractZoneExclusions(
  extent: PathsD,
  zones: ReadonlyArray<{
    pointsMm: ReadonlyArray<PcbPointMm>;
    clearanceMm: number;
  }>,
): PathsD {
  const usable = zones.filter((zone) => zone.pointsMm.length >= 3);
  if (usable.length === 0 || extent.length === 0) return extent;
  const halos: PathsD[] = [];
  for (const zone of usable) {
    const ring: PathsD = [pointsToPathD(ensureCcwRing(zone.pointsMm))];
    halos.push(
      dilateOrFail(ring, forbiddenDeltaMm(zone.clearanceMm), "zone exclusion"),
    );
  }
  return difference(extent, unionOrFail("zone exclusion", ...halos));
}

/** Remove every keepout interior from the extent (contract §3.4). */
function subtractKeepouts(
  extent: PathsD,
  rings: ReadonlyArray<ReadonlyArray<PcbPointMm>>,
): PathsD {
  // Every ring as an independent CCW solid: opposite windings would cancel
  // where two keepouts overlap under the non-zero fill rule (Astra S4 #1). The
  // derivation already normalises; this keeps raw callers safe too.
  const usable = rings.filter((ring) => ring.length >= 3);
  if (usable.length === 0 || extent.length === 0) return extent;
  const merged = unionOrFail(
    "keepout",
    usable.map((ring) => pointsToPathD(ensureCcwRing(ring))),
  );
  return difference(
    extent,
    dilateOrFail(merged, OUTPUT_GRID_STEP_MM, "keepout"),
  );
}

// --- Public parameters and result (contract §2, §8) --------------------------

export interface CopperFillPourParams {
  layer: PcbCopperLayerId;
  /**
   * The board's REAL stackup size. Required: the record layer policy (which
   * layers a `*.Cu` pad occupies, whether a via span is valid) is meaningless
   * without it, and a default would silently pour a 4-layer board as 2.
   */
  layerCount: PcbLayerCount;
  outline: PcbBoardOutline;
  placements: ReadonlyArray<PcbPlacedPart>;
  traces: ReadonlyArray<PcbTrace>;
  vias: ReadonlyArray<PcbVia>;
  /** Net id of the pour on this layer; same-net copper merges (no clearance). */
  pourNetId: string | null;
  /** `${placementId}|${padNumber}` → netId. Missing pads count as unknown net. */
  padNetIds: ReadonlyMap<string, string>;
  /**
   * Pre-built copper records for the SAME inputs (DRC builds them once per
   * context). Absent ⇒ the kernel builds its own; never a different board.
   */
  records?: CopperRecords;
  /** The zone author's own minimum — a floor under `clearanceForItem`. */
  clearanceMm: number;
  /**
   * Clearance to a different-net obstacle `M` (rule-semantics contract §6):
   * `max(c_zone, clearancePour(pourTo<kind>, layer, pourNet, M))`, resolved by
   * the SAME `RuleResolver` batch DRC uses. Required — a default would
   * re-introduce the board-tier-only fill that poured a 0.8 mm net class at
   * 0.5 mm (Astra S5 run 1 #1) and would ignore the per-kind board tier.
   */
  clearanceForItem: (item: CopperFillObstacle) => number;
  copperToBoardEdgeMm: number;
  /**
   * Clearance from poured copper to a NON-PLATED drill wall (mm) —
   * `copperToHoleClearanceMm(designRules)`, the SAME helper DRC's
   * `COPPER_TO_HOLE` reads (batch-DRC contract 06 §4), so the artwork and the
   * report cannot disagree about a hole. ABSENT ⇒ `copperToBoardEdgeMm`, which
   * is the pre-S7 behaviour: a non-plated wall is bare substrate, so the edge
   * rule is what the fill has always applied to it.
   */
  copperToHoleMm?: number;
  cutouts?: ReadonlyArray<PcbBoardCutout>;
  freeHoles?: ReadonlyArray<PcbFreeHole>;
  freePads?: ReadonlyArray<PcbFreePad>;
  /** Min disconnected island area to keep (mm²). Attached islands always kept. */
  minIslandAreaMm2?: number;
  /**
   * Zone override for unattached ("floating") islands — contract §8.
   * `"never"` keeps them all (min area 0); `{ minAreaMm2 }` keeps one when
   * `area ≥ minAreaMm2`; `"always"` removes every unattached island, unless
   * none is attached. Attached islands are kept in all three cases. When present
   * this WINS over an explicit `minIslandAreaMm2`; absent ⇒ `minIslandAreaMm2` /
   * the default.
   */
  islandRemoval?: PcbZoneIslandRemoval;
  /** Minimum copper width (mm) — necks below this are removed. */
  minThicknessMm?: number;
  /**
   * How same-net pads connect to the pour — contract §4. `"solid"` (default)
   * floods over the pad; `"thermal"` leaves a relief gap crossed by spokes
   * (IPC-2221); `"thruHoleThermal"` is `"thermal"` for drilled pads and
   * `"solid"` for SMD ones; `"none"` treats same-net pads as different-net
   * copper (full clearance halo, no island membership).
   */
  padConnection?: PcbZonePadConnection;
  /** Thermal spoke width (mm). Default 0.4. Only used when `padConnection` is `"thermal"`. */
  thermalSpokeWidthMm?: number;
  /** Thermal relief gap pad→pour (mm). Default 0.4. */
  thermalReliefGapMm?: number;
  /** Number of spokes per pad. Default 4. */
  thermalSpokeCount?: number;
  /** PAD-LOCAL angle of the first spoke (deg). Default 90 (edge midpoints), 45 on a round pad. */
  thermalSpokeAngleDeg?: number;
  /**
   * Outer ring (mm) of the zone the pour is clipped to. The fillable region
   * becomes `boardInsetExtent ∩ clipPolygon`. Omitted ⇒ board-wide pour.
   */
  clipPolygonMm?: ReadonlyArray<PcbPointMm>;
  /**
   * Hole rings of the SAME zone (contract §11), removed from the extent exactly
   * — a hole is part of the outline and carries no clearance.
   */
  clipHolesMm?: ReadonlyArray<ReadonlyArray<PcbPointMm>>;
  /**
   * Other effective zones on this layer that carve this one (contract §3.3),
   * each with the mutual clearance `max(c_Z, c_{Z'})`. Their polygons — not
   * their fills — so the result is independent of evaluation order.
   */
  excludeZonesMm?: ReadonlyArray<{
    pointsMm: ReadonlyArray<PcbPointMm>;
    clearanceMm: number;
  }>;
  /**
   * Keepout interiors (mm rings) removed from the fillable region — zone /
   * keepout contract §4 `copperPour`. Subtracted after the clip and before any
   * obstacle clearance, inflated by one output-grid step so nearest-grid
   * rounding of the result can never land inside the keepout.
   */
  excludePolygonsMm?: ReadonlyArray<ReadonlyArray<PcbPointMm>>;
}

/** A pour answered, but something about its inputs is worth reporting. */
export interface CopperFillWarning {
  /** A board-region ring could only be flattened unbiased (S2 `fallbacks`). */
  code: "region_ring_unbiased";
  ringIndex: number;
}

export interface CopperFillIsland {
  /** `[outer CCW, ...holes CW]`, quantised to the 0.1 µm output grid. */
  rings: PcbPointMm[][];
  /** `|outer| − Σ|holes|`, mm². */
  areaMm2: number;
  /** Area centroid of the outer ring (mm) — the DRC marker location. */
  centerMm: PcbPointMm;
  /** Sorted S1 item keys of the same-net copper this island merges with. */
  memberKeys: string[];
  /**
   * The island touches same-net bare copper — the island-REMOVAL criterion
   * (§8), not an electrical claim. `memberKeys.length > 0`.
   */
  attached: boolean;
  /** Bridges of each thermal pad this island joins (§6); absent without one. */
  thermalSpokes?: ThermalSpokes[];
}

export type CopperFillResult =
  | {
      status: "ok";
      islands: CopperFillIsland[];
      warnings: CopperFillWarning[];
    }
  | {
      status: "failed";
      reason: string;
      islands: [];
      warnings: CopperFillWarning[];
    };

/**
 * Is a trace's copper already fully covered by the filled pour islands? Used by
 * the redundant-trace cleanup: a same-net trace that lies entirely within the
 * pour is electrically redundant (the plane already provides that copper) and
 * can be deleted. Conservative — every segment stadium must lie strictly inside
 * a SINGLE island (outer ring, no hole contact), so a bridge between islands or
 * a failed fill yields "not covered" (no deletion), never a false positive.
 */
export function isTraceCoveredByPour(
  trace: PcbTrace,
  islands: ReadonlyArray<ReadonlyArray<ReadonlyArray<PcbPointMm>>>,
): boolean {
  const stadia = buildTraceMaskPolygons(trace, 0, true);
  if (stadia.length === 0 || islands.length === 0) return false;
  const rings: PcbPointMm[][] = [];
  for (const poly of stadia) {
    const ring = poly[0];
    if (!ring || ring.length < 3) return false;
    // Clipper-style `[x, y]` tuples → the `{ x, y }` points the S2 predicates read.
    rings.push(ring.map((pt) => ({ x: pt[0], y: pt[1] })));
  }
  // Covered ⇔ every segment stadium lies strictly inside ONE island's outer
  // ring and meets none of that island's holes. Geometric, not an area ratio:
  // the old "≥ 99.9 % of the mask area" test called a long trace covered when
  // its only uncovered part was the bridge between two islands, and deleting
  // it split the net (Astra S4 #2). A trace spanning two islands can never be
  // inside one of them, so it is never deleted. The tolerance is the kernel's
  // output grid: island rings are quantised, the stadium is not.
  const eps = 2 * OUTPUT_GRID_STEP_MM;
  return islands.some((island) => {
    const [outer, ...holes] = island;
    if (!outer || outer.length < 3) return false;
    // Symmetric hole test: a stadium lying ENTIRELY inside a hole touches no
    // hole boundary, so the one-directional "hole meets ring" test misses it.
    return rings.every(
      (ring) =>
        ringStrictlyInside(ring, outer, eps) &&
        holes.every((hole) => !ringsOverlapPositiveArea(ring, hole, eps)),
    );
  });
}

// --- Island order (contract §8) ----------------------------------------------

interface RingExtent {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function ringExtent(ring: ReadonlyArray<PcbPointMm>): RingExtent {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of ring) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

interface IslandOrderKey extends RingExtent {
  areaMm2: number;
  vertexCount: number;
  /** Vertices rotated to start at the lexicographically smallest (x, y). */
  canonical: number[];
}

/**
 * Total order over islands: extent, then area, then the canonical outer ring.
 * Every clause is needed — congruent islands tie on extent AND area, and only
 * the vertex sequence separates them. Rotating to the smallest vertex makes the
 * sequence independent of where clipper started tracing the contour.
 */
function islandOrderKey(
  outer: ReadonlyArray<PcbPointMm>,
  areaMm2: number,
): IslandOrderKey {
  const extent = ringExtent(outer);
  let startIndex = 0;
  for (let i = 1; i < outer.length; i += 1) {
    const p = outer[i]!;
    const best = outer[startIndex]!;
    if (p.x < best.x || (p.x === best.x && p.y < best.y)) startIndex = i;
  }
  const canonical: number[] = [];
  for (let i = 0; i < outer.length; i += 1) {
    const p = outer[(startIndex + i) % outer.length]!;
    canonical.push(p.x, p.y);
  }
  return { ...extent, areaMm2, vertexCount: outer.length, canonical };
}

/**
 * The island total order of contract §8: `(minX, minY, areaMm2, maxX, maxY,
 * vertex count, canonical outer ring)`. Applied INSIDE the kernel so every
 * consumer sees one order, exported so a consumer that indexes islands into
 * pour keys can reproduce it and so it is testable on its own.
 */
export function sortCopperFillIslands<
  T extends { rings: ReadonlyArray<ReadonlyArray<PcbPointMm>>; areaMm2: number },
>(islands: readonly T[]): T[] {
  return islands
    .map((island) => ({
      island,
      order: islandOrderKey(island.rings[0] ?? [], island.areaMm2),
    }))
    .sort((a, b) => compareIslandOrder(a.order, b.order))
    .map(({ island }) => island);
}

function compareIslandOrder(a: IslandOrderKey, b: IslandOrderKey): number {
  const scalar =
    a.minX - b.minX ||
    a.minY - b.minY ||
    a.areaMm2 - b.areaMm2 ||
    a.maxX - b.maxX ||
    a.maxY - b.maxY ||
    a.vertexCount - b.vertexCount;
  if (scalar !== 0) return scalar;
  for (let i = 0; i < a.canonical.length; i += 1) {
    const d = a.canonical[i]! - b.canonical[i]!;
    if (d !== 0) return d;
  }
  return 0;
}

// --- Canonical output rings (contract §8) ------------------------------------

/** Snap to the output grid, killing `-0` so two runs stringify identically. */
function quantizeCoord(value: number): number {
  const rounded = Math.round(value * OUTPUT_GRID_SCALE) / OUTPUT_GRID_SCALE;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * One canonical ring: quantised, duplicate-free, in the requested winding and
 * rotated to start at its lexicographically smallest vertex. Null when nothing
 * with an orientation survives — clipper can emit a ring that collapses on the
 * output grid.
 */
function canonicalRing(
  ring: ReadonlyArray<PcbPointMm>,
  winding: "ccw" | "cw",
): PcbPointMm[] | null {
  const points: PcbPointMm[] = [];
  for (const p of ring) {
    const q = { x: quantizeCoord(p.x), y: quantizeCoord(p.y) };
    const prev = points[points.length - 1];
    if (prev && prev.x === q.x && prev.y === q.y) continue;
    points.push(q);
  }
  while (points.length > 1) {
    const first = points[0]!;
    const last = points[points.length - 1]!;
    if (first.x !== last.x || first.y !== last.y) break;
    points.pop();
  }
  if (points.length < 3) return null;
  const signed = ringSignedArea(points);
  // Zero, or NaN from a coordinate that is no number.
  if (!signed) return null;
  const oriented =
    (winding === "ccw" ? signed < 0 : signed > 0) ? [...points].reverse() : points;
  let start = 0;
  for (let i = 1; i < oriented.length; i += 1) {
    const p = oriented[i]!;
    const best = oriented[start]!;
    if (p.x < best.x || (p.x === best.x && p.y < best.y)) start = i;
  }
  return start === 0
    ? oriented
    : [...oriented.slice(start), ...oriented.slice(0, start)];
}

/** Area centroid of a ring (mm); the vertex mean for a degenerate one. */
function areaCentroid(ring: ReadonlyArray<PcbPointMm>): PcbPointMm {
  let doubleArea = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const p = ring[i]!;
    const q = ring[(i + 1) % ring.length]!;
    const cross = p.x * q.y - q.x * p.y;
    doubleArea += cross;
    cx += (p.x + q.x) * cross;
    cy += (p.y + q.y) * cross;
  }
  if (Math.abs(doubleArea) > 0)
    return { x: cx / (3 * doubleArea), y: cy / (3 * doubleArea) };
  const n = Math.max(1, ring.length);
  let sx = 0;
  let sy = 0;
  for (const p of ring) {
    sx += p.x;
    sy += p.y;
  }
  return { x: sx / n, y: sy / n };
}

/**
 * One clipper island → the contract's canonical rings: rings canonicalised,
 * holes in the island order, area and centroid accumulated in THAT fixed order
 * so the floating-point result is identical under any input permutation.
 */
function canonicalIsland(
  island: CopperIsland,
): { rings: PcbPointMm[][]; areaMm2: number; centerMm: PcbPointMm } | null {
  const [rawOuter, ...rawHoles] = island.paths;
  const outer = rawOuter ? canonicalRing(rawOuter, "ccw") : null;
  if (!outer) return null;
  const holes = rawHoles
    .map((ring) => canonicalRing(ring, "cw"))
    .filter((ring): ring is PcbPointMm[] => ring !== null)
    .map((ring) => ({ ring, order: islandOrderKey(ring, ringArea(ring)) }))
    .sort((a, b) => compareIslandOrder(a.order, b.order))
    .map(({ ring }) => ring);
  let areaMm2 = ringArea(outer);
  for (const hole of holes) areaMm2 -= ringArea(hole);
  if (!(areaMm2 >= DEGENERATE_AREA_MM2)) return null;
  return { rings: [outer, ...holes], areaMm2, centerMm: areaCentroid(outer) };
}

/** The canonical island plus its S1 membership verdict. */
function toFillIsland(
  island: CopperIsland,
  sameNetItems: ReadonlyArray<IslandMemberCandidate>,
  thermalPads: ThermalReliefs["pads"],
): CopperFillIsland | null {
  const canonical = canonicalIsland(island);
  if (!canonical) return null;
  const indexed = indexRings(canonical.rings);
  const memberKeys = islandMemberKeys(canonical.rings, sameNetItems, indexed);
  const thermalSpokes = islandThermalSpokes(
    indexed,
    memberKeys,
    thermalPads,
    sameNetItems,
  );
  return {
    ...canonical,
    memberKeys,
    attached: memberKeys.length > 0,
    ...(thermalSpokes.length > 0 ? { thermalSpokes } : {}),
  };
}

/**
 * The per-layer UNION of several pours' islands (contract §9): the artwork must
 * carry ONE region set per copper layer, or a later same-net pour's `LPC` hole
 * erases an earlier pour's copper where their clearances differ. Re-splits the
 * merged copper and returns the rings in the §8 total order, so a nested island
 * always sorts after the ancestor whose hole contains it.
 *
 * Not a `CopperFillResult`: the union owns no net, no members and no removal
 * criterion — it is artwork, not a connectivity node. Rethrows
 * `CopperKernelError`; the caller must FAIL rather than ship less copper.
 */
export function unionPourIslands(
  pours: ReadonlyArray<ReadonlyArray<ReadonlyArray<PcbPointMm>>>,
): Array<{ rings: PcbPointMm[][]; areaMm2: number }> {
  const paths: PathsD = [];
  for (const rings of pours) {
    for (const ring of rings) paths.push(pointsToPathD(ring));
  }
  if (paths.length === 0) return [];
  const built: Array<{ rings: PcbPointMm[][]; areaMm2: number }> = [];
  for (const island of splitIslands(paths)) {
    const canonical = canonicalIsland(island);
    if (canonical) built.push(canonical);
  }
  // The inputs are kept islands (positive area), so an empty union is a
  // kernel collapse, never a geometric answer (§8) — the same rule
  // `unionOrFail` applies inside the pour; silently emitting no plane is the
  // one direction the artwork must never take (R2 finding 2).
  if (built.length === 0) throw new PourFailure("pour union collapsed");
  return sortCopperFillIslands(built);
}

function ringArea(ring: ReadonlyArray<PcbPointMm>): number {
  return Math.abs(ringSignedArea(ring));
}

// --- The pour ---------------------------------------------------------------

type IslandRemovalParams = Pick<
  CopperFillPourParams,
  "islandRemoval" | "minIslandAreaMm2"
>;

/**
 * Minimum unattached-island area (mm²) for the prune, resolving the zone
 * `islandRemoval` override onto the existing `minIslandAreaMm2` input
 * (contract §8). `"always"` becomes `+Infinity`, which no finite island area
 * can meet — so the prune keeps only attached islands. `islandRemoval` wins
 * over an explicit `minIslandAreaMm2`.
 */
function resolveMinIslandAreaMm2(params: IslandRemovalParams): number {
  const removal = params.islandRemoval;
  if (removal === "always") return Number.POSITIVE_INFINITY;
  if (removal === "never") return 0;
  // A non-finite threshold cannot be compared; fall to the safe tilt (only
  // attached islands survive) rather than silently keeping floating copper.
  if (removal) {
    return Number.isFinite(removal.minAreaMm2)
      ? Math.max(0, removal.minAreaMm2)
      : Number.POSITIVE_INFINITY;
  }
  return Math.max(
    0,
    params.minIslandAreaMm2 ?? DEFAULT_MIN_POUR_ISLAND_AREA_MM2,
  );
}

/**
 * The island-removal rule (contract §8). Exported so a report can fill a zone
 * once with every island kept and still tell which ones the board loses.
 */
export function keptIslands<
  T extends Pick<CopperFillIsland, "areaMm2" | "attached">,
>(islands: readonly T[], params: IslandRemovalParams): T[] {
  // As in KiCad: a zone that nothing touches yet, like a plane before its first
  // via, keeps its copper. Every piece of it would be an island.
  const keepsAll =
    params.islandRemoval === "always" && !islands.some((i) => i.attached);
  const minAreaMm2 = keepsAll ? 0 : resolveMinIslandAreaMm2(params);
  return islands.filter((i) => i.attached || i.areaMm2 >= minAreaMm2);
}

function sortWarnings(warnings: CopperFillWarning[]): CopperFillWarning[] {
  return [...warnings].sort(
    (a, b) => a.code.localeCompare(b.code) || a.ringIndex - b.ringIndex,
  );
}

/**
 * The single copper-pour kernel: one effective zone's copper on one layer.
 *
 * Pipeline (contract §3, as sets):
 *   1. extent  = board region inset by the edge clearance (S2, inward-biased),
 *                clipped to the zone polygon minus its holes, minus every
 *                higher-or-equal-priority zone of another net, minus every
 *                `copperPour` keepout.
 *   2. halo    = per-obstacle-net round-inflated different-net copper (§5),
 *                plus drill apertures, NPTH rings and thermal knockouts.
 *   3. raw     = extent − halo.
 *   4. min-width: chamfer-deflate by r then round-inflate by r (r=w/2−1 µm),
 *                 then RE-CLIP `∩ raw ∩ extent − halo` so clearance is exact.
 *   5. islands = split, canonicalise, drop degenerate, keep if area ≥ min OR
 *                attached, then sort into the §8 total order.
 *
 * Any clipper throw, a union of positive-area copper that empties, or a
 * positive dilation of a non-empty set that empties makes the whole pour
 * `failed` — the consumers then ship NO copper for the zone. An empty extent,
 * raw or fill for geometric reasons stays `ok` with zero islands (§8).
 */
export function buildCopperFillIslands(
  params: CopperFillPourParams,
): CopperFillResult {
  return fillPrepared(preparePour(params));
}

/** One zone before the slow part: its copper follows from `input` alone. */
export interface PreparedPour {
  removal: IslandRemovalParams;
  input: PourInput | CopperFillResult;
  /** The whole input as text; null when it cannot be written down. */
  key: string | null;
}

export function preparePour(params: CopperFillPourParams): PreparedPour {
  try {
    const input = collectPourInput(params);
    return { removal: params, input, key: pourKey(input) };
  } catch (error) {
    return { removal: params, input: failed(error, []), key: null };
  }
}

/** The key when the fill is not known yet: `fillFromKey` answers it on any thread. */
export function missingFillKey({ key }: PreparedPour): string | null {
  return key === null || fills.has(key) ? null : key;
}

export function fillPrepared({
  removal,
  input,
  key,
}: PreparedPour): CopperFillResult {
  if ("status" in input) return input;
  const filled = (key !== null && fills.get(key)) || fillPour(input, key);
  return filled.status === "failed"
    ? filled
    : ok(
        keptIslands(filled.islands, removal),
        filled.warnings,
      );
}

/** Every island of the zone, those the board loses included. */
export function fillFromKey(key: string): CopperFillResult {
  return fills.get(key) ?? fillPour(JSON.parse(key) as PourInput, key);
}

export function rememberFill(key: string, result: CopperFillResult): void {
  if (result.status === "failed") return;
  let points = 0;
  for (const island of result.islands)
    for (const ring of island.rings) points += ring.length;
  fills.set(key, result, points * BYTES_PER_POINT);
}

/** A point object and its place in the ring, roughly. */
const BYTES_PER_POINT = 48;

/**
 * The fills of the last boards. An edit changes the input of the zones it can
 * reach and of no other, so the others are found here.
 */
const fills = new ContentCache<CopperFillResult>({
  maxBytes: 64 * 1024 * 1024,
  minEntries: 32,
});

/**
 * Everything the copper of one zone on one layer follows from, as plain data.
 * Which islands the board loses (§8) is decided on the result.
 */
interface PourInput extends BareCopper {
  extent: Pick<
    CopperFillPourParams,
    | "outline"
    | "cutouts"
    | "clipPolygonMm"
    | "clipHolesMm"
    | "excludeZonesMm"
    | "excludePolygonsMm"
  >;
  edgeMm: number;
  minThicknessMm: number;
  copperToHoleMm: number;
  /** Absent when same-net pads are flooded solid. */
  thermal?: ThermalConfig;
  apertures: PourShape[];
  nonPlatedApertures: PourShape[];
}

/**
 * JSON writes every finite number so that it reads back as itself, and one that
 * is not finite as null, which the input holds nowhere else: such an input has
 * no key.
 */
function pourKey(input: PourInput): string | null {
  const key = JSON.stringify(input);
  return key.includes("null") ? null : key;
}

function fillPour(input: PourInput, key: string | null): CopperFillResult {
  const warnings: CopperFillWarning[] = [];
  let result: CopperFillResult;
  try {
    result = computePourIslands(input, warnings);
  } catch (error) {
    return failed(error, warnings);
  }
  if (key !== null) rememberFill(key, result);
  return result;
}

function failed(
  error: unknown,
  warnings: CopperFillWarning[],
): CopperFillResult {
  return {
    status: "failed",
    reason: error instanceof Error ? error.message : String(error),
    islands: [],
    warnings: sortWarnings(warnings),
  };
}

function collectPourInput(params: CopperFillPourParams): PourInput {
  const edgeMm = Math.max(0, params.copperToBoardEdgeMm);
  const zoneClearance = Math.max(0, params.clearanceMm);
  const minThicknessMm = Math.max(
    0,
    params.minThicknessMm ?? DEFAULT_MIN_COPPER_THICKNESS_MM,
  );
  const thermal = resolveThermalConfig(params, minThicknessMm);
  const freePads = params.freePads ?? [];
  const freeHoles = params.freeHoles ?? [];
  const records =
    params.records ??
    buildCopperRecords({
      layerCount: params.layerCount,
      placements: params.placements,
      padNetIds: params.padNetIds,
      freePads,
      traces: params.traces,
      vias: params.vias,
    });
  const stdFreePadIds = new Set(
    // `std` by TYPE, not by `freePadDrill`: a std pad is drilled by definition
    // whatever `drillMm` says (S3a), and a null drill must not cost it its
    // thermal bond (R1 #3).
    freePads.filter((p) => p.padType === "std").map((p) => p.id),
  );
  const { outline, cutouts, clipPolygonMm, clipHolesMm } = params;
  const { excludeZonesMm, excludePolygonsMm } = params;
  return {
    ...collectBareCopper({
      layer: params.layer,
      layerCount: params.layerCount,
      records,
      pourNetId: params.pourNetId,
      thermal,
      padConnection: params.padConnection,
      stdFreePadIds,
      obstacleClearanceMm: (item) =>
        Math.max(zoneClearance, params.clearanceForItem(item)),
    }),
    extent: {
      outline,
      cutouts,
      clipPolygonMm,
      clipHolesMm,
      excludeZonesMm,
      excludePolygonsMm,
    },
    edgeMm,
    minThicknessMm,
    // The value is DRC's `copperToHoleClearanceMm`, which defaults to the
    // board-edge rule — so an absent key reproduces the pre-S7 artwork exactly.
    copperToHoleMm: Math.max(0, params.copperToHoleMm ?? edgeMm),
    ...(thermal ? { thermal } : {}),
    apertures: collectApertures(
      params.vias,
      params.placements,
      freeHoles,
      freePads,
    ),
    nonPlatedApertures: collectNonPlatedApertures(
      freeHoles,
      freePads,
      params.placements,
    ),
  };
}

function computePourIslands(
  input: PourInput,
  warnings: CopperFillWarning[],
): CopperFillResult {
  const reliefs = buildThermalReliefs(input.relieved, input.thermal);
  const extent = buildPourExtent(input, warnings);
  if (extent.length === 0) return ok([], warnings);

  // Fail CLOSED, not open: for the *obstacle* set an empty result means "no
  // clearance hole", so a silent collapse would let the pour flood different-net
  // copper un-clearanced (a DRC short). `unionOrFail` / `dilateOrFail` refuse
  // the two collapses that cannot happen geometrically.
  const halos = buildObstacleHalos(
    input.diffNet,
    boundsOfPoints(extent.flat()),
  );

  // Drill apertures carry the same one-grid-step guard as every other
  // forbidden region (§3.2): rounding must never place pour copper inside a
  // hole, plated or not.
  const aperturePaths = dilateOrFail(
    multiPolyToPathsD(aperturePolygons(input.apertures)),
    OUTPUT_GRID_STEP_MM,
    "drill aperture",
  );
  // Non-plated holes get a hole-to-copper ring (§5); the bare hole itself is
  // already subtracted via `aperturePaths`.
  const npthHalo = dilateOrFail(
    multiPolyToPathsD(aperturePolygons(input.nonPlatedApertures)),
    forbiddenDeltaMm(input.copperToHoleMm),
    "non-plated hole",
  );

  const clearanceHoles = unionOrFail(
    "clearance",
    ...halos,
    aperturePaths,
    npthHalo,
    reliefs.knockout,
  );

  const raw = difference(extent, clearanceHoles);
  if (raw.length === 0) return ok([], warnings);

  let fill = raw;
  const sameNetItems = input.members.flatMap(memberCandidate);
  const r = input.minThicknessMm / 2 - MIN_THICKNESS_EPS_MM;
  if (r > 0) {
    const { copper, core } = separateCores(raw, r, sameNetItems);
    // The erosion may legitimately empty `core`; the re-inflation of a
    // non-empty core may not (§8 — a positive dilation cannot vanish).
    const restored = dilateOrFail(core, r, "minimum width");
    // Re-clip: round-inflate may bulge past the chamfer-eroded copper, so clamp
    // back inside it and the extent and re-subtract the holes → clearance exact.
    fill = difference(
      intersection(intersection(restored, copper), extent),
      clearanceHoles,
    );
  }
  if (fill.length === 0) return ok([], warnings);

  const built: CopperFillIsland[] = [];
  for (const island of splitIslands(fill)) {
    const made = toFillIsland(island, sameNetItems, reliefs.pads);
    if (made) built.push(made);
  }
  return ok(sortCopperFillIslands(built), warnings);
}

/**
 * The minimum width between the parts of a fill (§7). An erosion by `r` parts
 * the copper at every neck narrower than `2r`, but two cores less than `2r`
 * apart grow together again when they are restored, and the neck is back. There
 * the copper is cut, `2r` wide, so that a neck is either wide enough or gone.
 * A neck between two parts that a pad, track or via of the net joins at full
 * width stays: the copper of a thermal spoke that runs onto a pad narrows to
 * the ring around the hole, and the pad carries it.
 * Every round takes away a fixed share of a disc of `r`, so the rounds end.
 */
function separateCores(
  raw: PathsD,
  r: number,
  sameNetItems: ReadonlyArray<IslandMemberCandidate>,
): { copper: PathsD; core: PathsD } {
  let copper = raw;
  for (;;) {
    const core = offsetChamfer(copper, -r);
    const cores = splitIslands(core);
    const copperNear = ringsNear(copper);
    const necks = coreNecks(cores, r).flatMap(({ between, overlap }) => {
      const bounds = boundsOfPoints(overlap.flat());
      const neck = intersection(overlap, copperNear(bounds));
      return neck.length > 0 ? [{ between, neck }] : [];
    });
    if (necks.length === 0) return { copper, core };
    const partOf = joinedParts(cores, copper, r, sameNetItems);
    const cut = necks.flatMap(({ between: [one, two], neck }) =>
      partOf(one) === partOf(two) ? [] : neck,
    );
    if (cut.length === 0) return { copper, core };
    copper = difference(copper, dilateOrFail(cut, r, "neck"));
  }
}

/** For each core, the part that it is of when the items of the net are counted in. */
function joinedParts(
  cores: readonly CopperIsland[],
  copper: PathsD,
  r: number,
  sameNetItems: ReadonlyArray<IslandMemberCandidate>,
): (core: number) => number {
  const items = multiPolyToPathsD(
    sameNetItems.map(({ poly }) => poly.map(toCcw)),
  );
  const parts = splitIslands(offsetChamfer(union(copper, items), -r)).map(
    ({ paths }) => indexRings(paths),
  );
  const known = new Map<number, number>();
  return (core) => {
    let part = known.get(core);
    if (part === undefined) {
      // More copper can only make a core grow, so as a rule its first corner
      // already lies in its part.
      part = -1;
      for (const p of cores[core]!.paths[0]!) {
        part = parts.findIndex((one) => one.reaches(p, p, OUTPUT_GRID_STEP_MM));
        if (part >= 0) break;
      }
      // A core that is in no part is one of its own.
      if (part < 0) part = -1 - core;
      known.set(core, part);
    }
    return part;
  };
}

/** Where two different cores, restored by `r`, cover the same place. */
function coreNecks(
  cores: readonly CopperIsland[],
  r: number,
): Array<{ between: [number, number]; overlap: PathsD }> {
  const reachMm = r + OUTPUT_GRID_STEP_MM;
  const parts = cores.map(({ paths }) => ({
    paths,
    near: ringsNear(paths),
    bounds: boundsOfPoints(paths[0]!),
    edges: indexRings(paths),
  }));
  return parts.flatMap((part, i) =>
    parts.slice(i + 1).flatMap((other, k) => {
      if (!boundsMeet(part.bounds, other.bounds, 2 * reachMm)) return [];
      const near = part.edges
        .edgesNear(other.bounds, 2 * reachMm)
        .some(({ a, b, bounds }) =>
          other.edges
            .edgesNear(bounds, 2 * reachMm)
            .some((e) => segmentToSegmentDistance(a, b, e.a, e.b) <= 2 * reachMm),
        );
      if (!near) return [];
      // Only the copper that reaches the other core has a say, and a whole
      // plane takes long to restore.
      const [one, two] = [
        intersection(part.near(other.bounds, 3 * reachMm), boxAround(other.bounds, 3 * reachMm)),
        intersection(other.near(part.bounds, 3 * reachMm), boxAround(part.bounds, 3 * reachMm)),
      ].map((paths) => dilateOrFail(paths, reachMm, "neck"));
      return [{ between: [i, i + 1 + k], overlap: intersection(one!, two!) }];
    }),
  );
}

/** The rings that have a say within `marginMm` of a box; a plane has thousands. */
function ringsNear(
  paths: PathsD,
): (bounds: RingBounds, marginMm?: number) => PathsD {
  const boxes = paths.map(boundsOfPoints);
  return (bounds, marginMm = 0) =>
    paths.filter((_, i) => boundsMeet(boxes[i]!, bounds, marginMm));
}

function boxAround(bounds: RingBounds, marginMm: number): PathsD {
  const minX = bounds.minX - marginMm;
  const minY = bounds.minY - marginMm;
  const maxX = bounds.maxX + marginMm;
  const maxY = bounds.maxY + marginMm;
  return [
    [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: maxX, y: maxY },
      { x: minX, y: maxY },
    ],
  ];
}

/**
 * `Extent₃` (contract §3.1–§3.4): the S2 board region inset by the edge
 * clearance, clipped to the zone polygon minus its holes, minus every
 * higher-or-equal-priority zone of another net, minus every `copperPour`
 * keepout. Anti-extensive throughout, so an empty result is a legitimate "this
 * zone pours nothing".
 */
function buildPourExtent(
  { extent: params, edgeMm }: PourInput,
  warnings: CopperFillWarning[],
): PathsD {
  const region = buildBoardRegion(params.outline, params.cutouts ?? [], {
    bias: "board-inner",
  });
  for (const ringIndex of region.fallbacks)
    warnings.push({ code: "region_ring_unbiased", ringIndex });
  let extent = buildExtent(
    region,
    edgeMm,
    region.fallbacks.length > 0 ? REGION_FALLBACK_EPS_MM : 0,
  );
  extent = clipToZone(extent, params.clipPolygonMm, params.clipHolesMm);
  extent = subtractZoneExclusions(extent, params.excludeZonesMm ?? []);
  return subtractKeepouts(extent, params.excludePolygonsMm ?? []);
}

/**
 * Thermal config, built whenever the resolved mode for ANY pad can be thermal;
 * the per-pad decision (`thruHoleThermal` ⇒ drilled pads only) belongs to the
 * collector. Null ⇒ same-net pads flood solid.
 */
export function resolveThermalConfig(
  params: Pick<
    CopperFillPourParams,
    | "padConnection"
    | "thermalSpokeWidthMm"
    | "thermalReliefGapMm"
    | "thermalSpokeCount"
    | "thermalSpokeAngleDeg"
  >,
  minThicknessMm: number,
): ThermalConfig | null {
  if (
    params.padConnection !== "thermal" &&
    params.padConnection !== "thruHoleThermal"
  ) {
    return null;
  }
  return {
    // Spokes must be ≥ the min-copper-width floor, else the min-width open
    // would erase them and electrically isolate the pad from the pour (§6).
    spokeWidthMm: Math.max(
      minThicknessMm,
      params.thermalSpokeWidthMm ?? DEFAULT_THERMAL_SPOKE_WIDTH_MM,
    ),
    gapMm: Math.max(
      0,
      params.thermalReliefGapMm ?? DEFAULT_THERMAL_RELIEF_GAP_MM,
    ),
    spokeCount: Math.max(
      1,
      params.thermalSpokeCount ?? DEFAULT_THERMAL_SPOKE_COUNT,
    ),
    angleDeg: params.thermalSpokeAngleDeg,
  };
}

/**
 * `Hₒ = ∪_v offset(O_v, v + ε + q)` (contract §3.5): obstacles grouped by the
 * clearance THEIR net resolves to, each group unioned then inflated once.
 * Groups are visited in ascending numeric key order — a Map's insertion order
 * would leak the record order into the result (§12).
 */
function buildObstacleHalos(
  obstacles: ReadonlyArray<ObstacleCopper>,
  extent: RingBounds,
): PathsD[] {
  const byClearance = new Map<number, ClipperPolygon[]>();
  for (const { shape, clearanceMm } of obstacles) {
    const drawn = shapeRing(shape);
    if (!drawn) continue;
    // Every obstacle as an independent CCW solid: pad rings arrive CCW, a
    // mirrored pad ring and every stadium arrive CW, and the NonZero union would
    // cancel a CW ring inside a CCW one into a hole — an un-clearanced void the
    // pour then floods (Astra S5 run 2 #1, the keepout lesson of S4 again).
    const ring = toCcw(drawn);
    // An obstacle thinner than the output grid quantises to nothing inside the
    // union while the union stays non-empty, so its clearance band silently
    // vanishes (Astra S5 run 2 #8). Positive-area copper the kernel cannot
    // represent is a failure, never an un-clearanced pour.
    const canonical = canonicalRing(ring.map(([x, y]) => ({ x, y })), "ccw");
    if (!canonical)
      throw new PourFailure("obstacle copper below the output resolution");
    // A board can carry hundreds of small zones: what is out of reach is left out.
    const reachMm = forbiddenDeltaMm(clearanceMm);
    if (!boundsMeet(boundsOfPoints(canonical), extent, reachMm)) continue;
    const group = byClearance.get(clearanceMm);
    if (group) group.push([ring]);
    else byClearance.set(clearanceMm, [[ring]]);
  }
  const halos: PathsD[] = [];
  for (const value of [...byClearance.keys()].sort((a, b) => a - b)) {
    const merged = unionOrFail(
      "obstacle",
      multiPolyToPathsD(byClearance.get(value)!),
    );
    halos.push(dilateOrFail(merged, forbiddenDeltaMm(value), "obstacle halo"));
  }
  return halos;
}

function ok(
  islands: CopperFillIsland[],
  warnings: CopperFillWarning[],
): CopperFillResult {
  return { status: "ok", islands, warnings: sortWarnings(warnings) };
}

/**
 * The rings view onto the pour — Gerber regions, the cloud snapshot and the
 * redundant-trace cleanup. A `failed` pour yields `[]` (no copper); a consumer
 * that must tell a failure from an empty extent reads `buildCopperFillIslands`.
 */
export function buildCopperFillPourPaths(
  params: CopperFillPourParams,
): PcbPointMm[][][] {
  return buildCopperFillIslands(params).islands.map((island) => island.rings);
}
