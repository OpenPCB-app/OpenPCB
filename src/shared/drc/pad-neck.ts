/**
 * Where a track may be narrower than its net class: at a pad whose neighbours
 * leave no room for that width (05 §3.1). The net-class check and the
 * autorouter both take the answer from here.
 */
import type { PcbCopperLayerId, PcbPointMm } from "../../sdks/designer";
import { boundsOverlap } from "../pcb-connectivity/touch";
import { convexDistance } from "../pcb-geometry/rounded-shape";
import { segmentSublevelInterval } from "../pcb-geometry/segment-sublevel";
import { clearanceViolated, GEOM_EPS_MM } from "../pcb-geometry/tolerance";
import type { DrcPad, DrcTrace, LegalityContext } from "./drc-context";
import { fabPresetOn } from "./fab-presets";
import { isInternalCopperLayer } from "./ipc2221-spacing";

export interface NeckZone {
  pad: DrcPad;
  /** The pads of other nets that crowd it. */
  neighbours: Array<{
    pad: DrcPad;
    /** A centreline this close to the pad is too close for the full width. */
    closeMm: number;
    /** As far as a track of the full width beside the pad would reach. */
    reachMm: number;
  }>;
}

/** Null when no pad of another net is near enough to crowd this one. */
export function neckZoneAt(
  ctx: LegalityContext,
  pad: DrcPad,
  layer: PcbCopperLayerId,
  netId: string,
  widthMm: number,
): NeckZone | null {
  const exposed = !isInternalCopperLayer(layer);
  const fabMm = fabPresetOn(layer, ctx.board)?.minClearanceMm ?? 0;
  const halo = widthMm / 2 + Math.max(ctx.maxClearanceBoundMm, fabMm);
  const neighbours: NeckZone["neighbours"] = [];
  for (const other of ctx.pads) {
    if (
      other.bounds.minX > pad.bounds.maxX + halo ||
      other.bounds.maxX < pad.bounds.minX - halo ||
      other.bounds.minY > pad.bounds.maxY + halo ||
      other.bounds.maxY < pad.bounds.minY - halo ||
      !other.layers.includes(layer)
    ) {
      continue;
    }
    const otherNetId = ctx.tierNetOf(other);
    if (otherNetId === netId) continue;
    const clearanceMm = Math.max(
      fabMm,
      ctx.resolver.clearance(
        "traceToPad",
        layer,
        { netId, pointMm: pad.center, exposed },
        { netId: otherNetId, pointMm: other.center, exposed },
      ).mm,
    );
    const closeMm = clearanceMm + widthMm / 2;
    const gap = gapTo(other, pad.rounded.core) - pad.rounded.radiusMm;
    if (!clearanceViolated(gap, closeMm)) continue;
    neighbours.push({ pad: other, closeMm, reachMm: clearanceMm + widthMm });
  }
  return neighbours.length > 0 ? { pad, neighbours } : null;
}

/** From the pad's copper to a point or a segment. */
const gapTo = ({ rounded }: DrcPad, points: readonly PcbPointMm[]): number =>
  convexDistance(points, rounded.core) - rounded.radiusMm;

/**
 * The line passes a neighbour that leaves no room for the full width, goes no
 * further from the pad than such a track beside a neighbour would lie, and off
 * the pad it stays as close to one of the neighbours.
 */
export function isNeckIn(
  zone: NeckZone,
  pointsMm: readonly PcbPointMm[],
): boolean {
  const spots = [{ pad: zone.pad, reachMm: 0 }, ...zone.neighbours];
  const furthest = Math.max(...zone.neighbours.map((n) => n.reachMm));
  if (pointsMm.some((p) => gapTo(zone.pad, [p]) > furthest + GEOM_EPS_MM)) {
    return false;
  }
  let crowded = false;
  for (let i = 1; i < pointsMm.length; i += 1) {
    const a = pointsMm[i - 1]!;
    const b = pointsMm[i]!;
    crowded ||= zone.neighbours.some((n) =>
      clearanceViolated(gapTo(n.pad, [a, b]), n.closeMm),
    );
    const spans = spots
      .flatMap(({ pad: { rounded }, reachMm }) => {
        const target = { kind: "convex" as const, points: [...rounded.core] };
        const radius = rounded.radiusMm + reachMm;
        return segmentSublevelInterval(a, b, target, radius) ?? [];
      })
      .sort((p, q) => p.s0 - q.s0);
    let covered = 0;
    for (const { s0, s1 } of spans) {
      if (s0 > covered + GEOM_EPS_MM) break;
      covered = Math.max(covered, s1);
    }
    if (covered < Math.hypot(b.x - a.x, b.y - a.y) - GEOM_EPS_MM) return false;
  }
  return crowded;
}

/** The track is a neck at one of the pads of its net. */
export function isPadNeck(
  ctx: LegalityContext,
  track: DrcTrace,
  netId: string,
  classWidthMm: number,
): boolean {
  const { pointsMm, layer } = track;
  if (pointsMm.length < 2) return false;
  const ends = [pointsMm[0]!, pointsMm[pointsMm.length - 1]!];
  return ctx.pads.some((pad) => {
    if (!boundsOverlap(pad.bounds, track.bounds, 0)) return false;
    if (!pad.layers.includes(layer) || ctx.tierNetOf(pad) !== netId) {
      return false;
    }
    if (!ends.some((end) => gapTo(pad, [end]) <= GEOM_EPS_MM)) return false;
    const zone = neckZoneAt(ctx, pad, layer, netId, classWidthMm);
    return zone !== null && isNeckIn(zone, pointsMm);
  });
}
