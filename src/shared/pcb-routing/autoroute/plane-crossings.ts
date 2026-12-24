import type { PcbTrace } from "../../../sdks/designer";
import type { LegalityContext } from "../../drc/drc-context";
import { isInternalCopperLayer } from "../../drc/ipc2221-spacing";
import { pointInPolygon } from "../../pcb-geometry/pcb-clearance-geometry";
import { splitSegmentAtRings } from "../../pcb-geometry/region-rings";
import { NM } from "./shape";
import type { AutoroutePlaneCrossing } from "./types";

/** Where the tracks run on an inner layer through the zone of another net. */
export function planeCrossings(
  ctx: LegalityContext,
  traces: readonly PcbTrace[],
): AutoroutePlaneCrossing[] {
  const found = new Map<string, AutoroutePlaneCrossing>();
  for (const { layer, netId, pointsNm } of traces) {
    if (!isInternalCopperLayer(layer)) continue;
    // In the order they are filled in: where two overlap, the first has it.
    const zones = ctx.copperZones
      .filter((z) => z.layer === layer && z.netId !== null)
      .map(({ netId: owner, region }) => ({
        netId: owner!,
        rings:
          region.kind === "board"
            ? null
            : [region.pointsMm, ...(region.holesMm ?? [])],
      }));
    const rings = zones.flatMap((z) => z.rings ?? []);
    const points = pointsNm.map((p) => ({ x: p.x / NM, y: p.y / NM }));
    for (let i = 1; i < points.length; i += 1) {
      const parts = splitSegmentAtRings(points[i - 1]!, points[i]!, rings);
      for (const { a, b } of parts) {
        const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const zone = zones.find(
          (z) =>
            z.rings === null ||
            z.rings.every(
              (ring, k) => pointInPolygon(middle, ring) === (k === 0),
            ),
        );
        if (!zone || zone.netId === netId) continue;
        const key = `${layer}|${zone.netId}`;
        const crossing = found.get(key) ?? {
          netId: zone.netId,
          layer,
          lengthMm: 0,
        };
        crossing.lengthMm += Math.hypot(b.x - a.x, b.y - a.y);
        found.set(key, crossing);
      }
    }
  }
  return [...found.values()];
}
