import type { PcbCopperLayerId, PcbPointMm } from "../../../../../sdks/designer";
import type { DrcTrace } from "../../../../../shared/drc/drc-context";
import { resolveDiffPairsFull } from "../../../../../shared/drc/diff-pair-resolver";
import type { PourCopperItem } from "../../../../../shared/pcb-connectivity/copper-items";
import { pointInPolygon } from "../../../../../shared/pcb-geometry/pcb-clearance-geometry";
import { indexRings, type IndexedRings } from "../../../../../shared/pcb-geometry/region-index";
import { boundsOfPoints } from "../../../../../shared/pcb-geometry/region-rings";
import { ringSignedArea } from "../../../../../shared/pcb-geometry/ring-utils";
import { segmentToSegmentDistance } from "../../../../../shared/pcb-geometry/pcb-trace-geometry";
import { segmentContactParams } from "../../../../../shared/pcb-geometry/segment-predicates";
import { GEOM_EPS_MM } from "../../../../../shared/pcb-geometry/tolerance";
import { DEFAULT_THERMAL_RELIEF_GAP_MM } from "../../../../../shared/rendering/copper-fill/copper-fill-geometry";
import { boxesOverlap, mm, xy, type Box } from "./board-model";
import { beyondLimit, count, distanceMm, NO_LIMIT, push, type CheckResult, type Fields, type Finding, type ReviewBoard } from "./review-board";

type Ring = readonly PcbPointMm[];

/** One filled piece of a ground or supply zone. */
interface Plane { netId: string; layer: PcbCopperLayerId; box: Box; holes: ReadonlyArray<{ points: Ring; box: Box }>; copper: IndexedRings }

/** A run of track with no plane on either neighbour layer. */
interface Gap { layer: PcbCopperLayerId; planeLayer: PcbCopperLayerId; from: PcbPointMm; to: PcbPointMm; middle: PcbPointMm; lengthMm: number; between: [string, string] | null; hole: Ring | null; /** The plane goes on at both ends. */ crossed: boolean }

interface NetCoverage { trackMm: number; groundMm: number; gapMm: number; gaps: Gap[] }

export interface PlaneCoverage {
  byNet: Map<string, NetCoverage>;
  /** Track length on layers whose neighbours carry no plane at all, by layer and net. */
  noPlane: Map<PcbCopperLayerId, Map<string, number>>;
  skippedMm: number;
}

function holds({ minX, minY, maxX, maxY }: Box, { x, y }: PcbPointMm): boolean { return x >= minX && x <= maxX && y >= minY && y <= maxY; }

function planesByLayer(review: ReviewBoard): Map<PcbCopperLayerId, Plane[]> {
  const planes = new Map<PcbCopperLayerId, Plane[]>();
  for (const { netId, layer, rings, bounds } of review.pours) {
    if (!review.groundNets.has(netId) && !review.supplyNets.has(netId)) continue;
    push(planes, layer, { netId, layer, box: bounds, holes: rings.slice(1).map((points) => ({ points, box: boundsOfPoints(points) })), copper: indexRings(rings) });
  }
  return planes;
}

/** Cuts a segment wherever it meets the edge of a plane. */
function cut(a: PcbPointMm, b: PcbPointMm, planes: readonly Plane[]): number[] {
  const box = boundsOfPoints([a, b]);
  const at = [0, 1];
  for (const { copper } of planes) {
    for (const edge of copper.edgesNear(box, 0)) at.push(...segmentContactParams(a, b, edge.a, edge.b, GEOM_EPS_MM));
  }
  return at.sort((x, y) => x - y);
}

/** Added to every clearance: the fill keeps about 0.011 mm more than the rule, for its arcs and its output grid. */
const FILL_MARGIN_MM = 0.02;

/** The largest distance the rules of this board keep between a zone and another net, and the gap around pads on spokes. High voltage is left out: its openings are gaps. */
function zoneClearance(review: ReviewBoard): number {
  const { ctx } = review;
  return FILL_MARGIN_MM + Math.max(...(["pourToTrace", "pourToPad", "pourToVia", "pourToPour"] as const).map((kind) => ctx.resolver.clearanceBound(kind, null, null)),
    ...review.board.pcb.board.netClasses.map((item) => item.clearanceMm), ...ctx.copperZones.flatMap((zone) => [zone.clearanceMm ?? 0, zone.thermal?.gapMm ?? DEFAULT_THERMAL_RELIEF_GAP_MM]));
}

/**
 * The hole a plane keeps around one pad or via is no gap in the return path: every plane has them. It is
 * recognised by its size, which is that pad or via plus the widest clearance.
 */
function clearanceTest(review: ReviewBoard): (gap: Gap) => boolean {
  const halo = zoneClearance(review);
  const holes = [...review.ctx.vias, ...review.ctx.pads].map((item) => ({ layers: item.layers, box: { minX: item.bounds.minX - halo, minY: item.bounds.minY - halo, maxX: item.bounds.maxX + halo, maxY: item.bounds.maxY + halo } }));
  return ({ planeLayer, from, to, hole }) => {
    const box = boundsOfPoints(hole ?? [from, to]);
    return holes.some((item) => (item.layers as string[]).includes(planeLayer) && item.box.minX <= box.minX && item.box.minY <= box.minY && item.box.maxX >= box.maxX && item.box.maxY >= box.maxY);
  };
}

const coverages = new WeakMap<ReviewBoard, PlaneCoverage>();

/** For every track that is not ground: how much of its centreline has a ground or supply plane on a neighbour layer. */
export function planeCoverage(review: ReviewBoard): PlaneCoverage {
  const known = coverages.get(review);
  if (known) return known;
  const { layers } = review.board;
  const planes = planesByLayer(review);
  const isClearance = clearanceTest(review);
  const result: PlaneCoverage = { byNet: new Map(), noPlane: new Map(), skippedMm: 0 };
  for (const trace of review.ctx.traces) {
    if (!trace.netId || review.groundNets.has(trace.netId)) continue;
    const index = layers.indexOf(trace.layer);
    const length = trace.pointsMm.reduce((sum, point, at) => at ? sum + distanceMm(point, trace.pointsMm[at - 1]!) : 0, 0);
    const near = [layers[index - 1], layers[index + 1]].flatMap((layer) => layer ? planes.get(layer) ?? [] : []);
    const net = result.byNet.get(trace.netId) ?? { trackMm: 0, groundMm: 0, gapMm: 0, gaps: [] };
    result.byNet.set(trace.netId, net);
    net.trackMm += length;
    if (index < 0 || !near.length) {
      const nets = result.noPlane.get(trace.layer) ?? new Map<string, number>();
      nets.set(trace.netId, (nets.get(trace.netId) ?? 0) + length);
      result.noPlane.set(trace.layer, nets);
      continue;
    }
    for (const gap of gapsUnder(trace, near, (lengthMm) => { net.groundMm += lengthMm; }, review.groundNets)) {
      if (isClearance(gap) || (gap.lengthMm <= trace.widthMm && !cutsWholeWidth(gap, trace.widthMm, near))) result.skippedMm += gap.lengthMm;
      else {
        net.gapMm += gap.lengthMm;
        net.gaps.push(gap);
      }
    }
  }
  coverages.set(review, result);
  return result;
}

/** The parts of a line between the edges of the planes, each with the planes under it. */
function stretches(a: PcbPointMm, b: PcbPointMm, planes: readonly Plane[]) {
  const at = (t: number): PcbPointMm => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  const cuts = cut(a, b, planes);
  return cuts.slice(1).flatMap((end, index) => {
    const [from, to, middle] = [at(cuts[index]!), at(end), at((cuts[index]! + end) / 2)];
    const lengthMm = distanceMm(from, to);
    return lengthMm <= GEOM_EPS_MM ? [] : [{ from, to, middle, lengthMm, over: planes.filter(({ box, copper }) => holds(box, middle) && copper.contains(middle)) }];
  });
}

/**
 * A slot narrower than the track still cuts the return path when it runs below both edges of the track, straight or
 * at up to 45 degrees. Two zones of one net drawn edge to edge leave less than the margin of the fill: that is no slot.
 */
function cutsWholeWidth({ crossed, from, to, middle, lengthMm }: Gap, widthMm: number, near: readonly Plane[]): boolean {
  const chordMm = distanceMm(from, to);
  if (!crossed || lengthMm <= FILL_MARGIN_MM || chordMm <= GEOM_EPS_MM) return false;
  const [x, y] = [(to.x - from.x) / chordMm, (to.y - from.y) / chordMm];
  const reach = (lengthMm + widthMm) / 2;
  return [widthMm / 2, -widthMm / 2].every((side) => {
    const at = (along: number): PcbPointMm => ({ x: middle.x + x * along - y * side, y: middle.y + y * along + x * side });
    return stretches(at(-reach), at(reach), near).some(({ over }) => !over.length);
  });
}

function gapsUnder(trace: DrcTrace, near: readonly Plane[], onGround: (lengthMm: number) => void, groundNets: ReadonlySet<string>): Gap[] {
  const gaps: Gap[] = [];
  let open: Gap | null = null;
  let last: Plane | null = null;
  let straightMm = 0;
  for (let index = 1; index < trace.pointsMm.length; index += 1) {
    for (const { from, to, middle, lengthMm, over } of stretches(trace.pointsMm[index - 1]!, trace.pointsMm[index]!, near)) {
      if (over.length) {
        if (over.some((plane) => groundNets.has(plane.netId))) onGround(lengthMm);
        if (open && last) {
          open.crossed = true;
          if (!over.includes(last)) open.between = [last.netId, over[0]!.netId];
        }
        open = null;
        last = over[0]!;
        continue;
      }
      if (open) {
        // The place reported is the middle of the longest straight part, so that it lies on the track.
        if (lengthMm > straightMm) { open.middle = middle; straightMm = lengthMm; }
        open.lengthMm += lengthMm;
        open.to = to;
        continue;
      }
      const holed = near.flatMap((plane) => plane.holes.filter(({ points, box }) => holds(box, middle) && pointInPolygon(middle, points)).map(({ points }) => ({ plane, points })))[0];
      open = { layer: trace.layer, planeLayer: (holed?.plane ?? near[0]!).layer, from, to, middle, lengthMm, between: null, hole: holed?.points ?? null, crossed: false };
      straightMm = lengthMm;
      gaps.push(open);
    }
  }
  return gaps;
}

/** What made the gap: the other tracks on the plane's layer that are close enough to push the zone away. */
function cutBy(review: ReviewBoard, { planeLayer, from, to }: Gap): string[] {
  const halo = zoneClearance(review);
  const box = boundsOfPoints([from, to]);
  return [...new Set(review.ctx.traces.filter((trace) => trace.layer === planeLayer && trace.netId && boxesOverlap(trace.bounds, box, halo) &&
    trace.pointsMm.some((point, at) => at > 0 && segmentToSegmentDistance(from, to, trace.pointsMm[at - 1]!, point) <= halo + trace.halfWidthMm)).map((trace) => review.net(trace.netId!)))];
}

function areaOf(pour: PourCopperItem): number {
  return pour.rings.reduce((sum, ring, index) => sum + (index ? -1 : 1) * Math.abs(ringSignedArea(ring)), 0);
}

export function checkReferencePlanes(review: ReviewBoard): CheckResult {
  const { board, ctx } = review;
  const coverage = planeCoverage(review);
  const { pairs } = resolveDiffPairsFull(board.pcb.board.diffPairs, board.pcb.netNames);
  const critical = new Set([...pairs.flatMap((pair) => [pair.pNetId, pair.nNetId]), ...(board.pcb.board.lengthMatchGroups ?? []).flatMap((group) => group.netIds)]);

  const gapRows: Array<{ value: number; weight: number; row: Fields }> = [];
  for (const [netId, { gaps, gapMm, trackMm }] of coverage.byNet) {
    if (!gaps.length) continue;
    const worst = gaps.reduce((a, b) => b.lengthMm > a.lengthMm ? b : a);
    const causes = cutBy(review, worst);
    const box = worst.hole && boundsOfPoints(worst.hole);
    gapRows.push({ value: worst.lengthMm, weight: worst.lengthMm * (critical.has(netId) ? 1000 : review.supplyNets.has(netId) ? 0.001 : 1), row: {
      net: review.net(netId), layer: worst.layer, plane_layer: worst.planeLayer, at_mm: xy(worst.middle), longest_gap_mm: mm(worst.lengthMm), over_gaps_mm: mm(gapMm), of_track_mm: mm(trackMm), gaps: gaps.length,
      ...(worst.between && worst.between[0] !== worst.between[1] ? { crosses_from_to: worst.between.map((id) => review.net(id)) } : {}),
      cause: causes.length ? `cut by ${causes.slice(0, 4).join(", ")}` : box ? `opening of ${mm(box.maxX - box.minX)} x ${mm(box.maxY - box.minY)} mm` : "the plane ends here",
      ...(critical.has(netId) ? { pair_or_length_group: true } : {}) } });
  }
  const limited = review.request.limits.over_gap_mm !== undefined;
  const findings: Finding[] = limited ? beyondLimit(review, "over_gap_mm", "track_over_gap_in_plane", gapRows)
    : gapRows.map(({ weight, row }) => ({ what: "track_over_gap_in_plane", weight, row: { ...row, limit: NO_LIMIT } }));

  for (const [layer, nets] of coverage.noPlane) {
    const trackMm = [...nets.values()].reduce((a, b) => a + b, 0);
    const index = board.layers.indexOf(layer);
    findings.push({ what: "no_plane_next_to_layer", weight: trackMm, row: { layer, neighbour_layers: [board.layers[index - 1], board.layers[index + 1]].filter(Boolean), track_mm: mm(trackMm), nets: nets.size,
      measured: "no filled ground or supply zone on a neighbour layer", limit: NO_LIMIT } });
  }

  // One zone can fill several pieces; they are one conductor only where vias or tracks join them. A piece that touches nothing is dead copper.
  const zones = ctx.pourResults().filter(({ zone }) => zone.netId !== null).map(({ zone }) => zone);
  const pieces = new Map<number, PourCopperItem[]>();
  for (const pour of review.pours) push(pieces, pour.pourIndex, pour);
  const foreignMm = (layer: PcbCopperLayerId, netId: string) => {
    const nets = new Map<string, number>();
    for (const trace of ctx.traces) {
      if (trace.layer !== layer || !trace.netId || trace.netId === netId) continue;
      nets.set(trace.netId, (nets.get(trace.netId) ?? 0) + trace.pointsMm.reduce((sum, point, at) => at ? sum + distanceMm(point, trace.pointsMm[at - 1]!) : 0, 0));
    }
    return [...nets].sort((a, b) => b[1] - a[1]);
  };
  const longest = (nets: ReturnType<typeof foreignMm>, amount: number) => nets.slice(0, amount).map(([netId, length]) => `${review.net(netId)} ${mm(length)} mm`);
  const { componentOf } = review.connectivity;
  for (const [index, list] of pieces) {
    if (list.length < 2) continue;
    const areas = list.map(areaOf).sort((a, b) => b - a);
    const used = list.filter((pour) => pour.memberKeys.size > 0);
    const parts = new Set(used.map((pour) => componentOf.get(pour.key))).size;
    const { layer, netId } = list[0]!;
    findings.push({ what: "zone_in_pieces", weight: areas.slice(1).reduce((a, b) => a + b, 0) * (parts > 1 ? 1000 : 1), row: { net: review.net(netId), layer, zone_id: zones[index]?.id, pieces: list.length,
      ...(used.length < list.length ? { pieces_that_touch_nothing: list.length - used.length } : {}),
      ...(used.length > 1 ? { joined: parts === 1 ? "all, over other layers or tracks" : `no: ${count(parts, "separate part")}` } : {}),
      areas_mm2: areas.slice(0, 6).map((area) => Math.round(area * 10) / 10),
      other_tracks_on_layer: longest(foreignMm(layer, netId), 3), limit: NO_LIMIT } });
  }

  // A layer that is mostly one zone and has fewer other tracks than its neighbours is meant as a plane.
  const boardMm2 = Math.abs(ringSignedArea(ctx.boardRegion.outer)) - ctx.boardRegion.holes.reduce((sum, ring) => sum + Math.abs(ringSignedArea(ring)), 0);
  const layerRows = board.layers.map((layer) => {
    const byNet = new Map<string, number>();
    for (const pour of review.pours) if (pour.layer === layer) byNet.set(pour.netId, (byNet.get(pour.netId) ?? 0) + areaOf(pour));
    const main = [...byNet].sort((a, b) => b[1] - a[1])[0];
    const others = foreignMm(layer, main?.[0] ?? "");
    return { layer, main, others, otherMm: others.reduce((sum, [, length]) => sum + length, 0) };
  });
  layerRows.forEach(({ layer, main, others, otherMm }, index) => {
    const beside = [layerRows[index - 1], layerRows[index + 1]].filter((item) => item !== undefined);
    if (!main || main[1] / boardMm2 <= 0.5 || otherMm === 0 || !beside.some((item) => item.otherMm > otherMm)) return;
    findings.push({ what: "signals_on_plane_layer", weight: otherMm, row: { layer, plane: `${review.net(main[0])}, ${Math.round(100 * main[1] / boardMm2)} % of the board`, track_mm: mm(otherMm), longest: longest(others, 5), limit: NO_LIMIT } });
  });

  return {
    lookedAt: { nets_with_tracks: coverage.byNet.size, tracks: ctx.traces.filter((trace) => trace.netId && !review.groundNets.has(trace.netId)).length, zones: pieces.size },
    findings,
    measured: { layers: layerRows.map(({ layer, main, otherMm }) => ({ layer, zone: main ? `${review.net(main[0])}, ${Math.round(100 * main[1] / boardMm2)} % of the board` : "none", other_tracks_mm: mm(otherMm) })) },
    how: "The centreline of every track that is not ground is compared with the filled ground and supply zones on the layers directly above and below; a gap is where neither has copper. " +
      `Left out: the clearance around a single pad or via, and stretches shorter than the track is wide unless they cut through below its whole width, ${mm(coverage.skippedMm)} mm in all. A gap is measured per track, not across tracks that meet. Zones of other nets do not count as planes. A layer counts as a plane layer when one net covers more than half of the board and a neighbour layer carries more other tracks. ` +
      "Signal speed is not known, so no length is called too long.",
  };
}
