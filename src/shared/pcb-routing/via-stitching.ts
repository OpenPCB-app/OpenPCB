import type { PcbPointMm } from "../../sdks/designer";
import { pointInPolygon } from "../pcb-geometry/pcb-clearance-geometry";
import {
  boundsContainPoint,
  boundsOfPoints,
  nearRing,
  type RingBounds,
} from "../pcb-geometry/region-rings";
import { ensureCcwRing } from "../pcb-geometry/ring-utils";
import { offsetRound } from "../rendering/copper-fill/copper-geometry-kernel";

/** Where the vias of a pattern would stand; whether they fit is another question. */

/** A square grid in the middle of the box, the same margin on opposite sides. */
export function gridPoints(box: RingBounds, pitchMm: number): PcbPointMm[] {
  const along = (from: number, to: number): number[] => {
    const steps = Math.floor((to - from) / pitchMm + 1e-9);
    const first = (from + to - steps * pitchMm) / 2;
    return Array.from({ length: steps + 1 }, (_, i) => first + i * pitchMm);
  };
  const columns = along(box.minX, box.maxX);
  return along(box.minY, box.maxY).flatMap((y) =>
    columns.map((x) => ({ x, y })),
  );
}

/** Evenly along the outline, `insetMm` inside of it and at least a pitch apart. */
export function edgePoints(
  outline: readonly PcbPointMm[],
  insetMm: number,
  pitchMm: number,
): PcbPointMm[] {
  return offsetRound([[...ensureCcwRing(outline)]], -insetMm).flatMap(
    (ring) => {
      const sides = ring.map((a, i) => {
        const b = ring[(i + 1) % ring.length]!;
        return { a, b, length: Math.hypot(b.x - a.x, b.y - a.y) };
      });
      const total = sides.reduce((sum, side) => sum + side.length, 0);
      const count = Math.max(1, Math.floor(total / pitchMm + 1e-9));
      const points: PcbPointMm[] = [];
      let walked = 0;
      for (const { a, b, length } of sides) {
        while (points.length < count) {
          const at = (points.length * total) / count - walked;
          if (at > length) break;
          points.push({
            x: a.x + ((b.x - a.x) * at) / length,
            y: a.y + ((b.y - a.y) * at) / length,
          });
        }
        walked += length;
      }
      return points;
    },
  );
}

/** Evenly on a circle, the first one `turn` radians from +x. */
export function circlePoints(
  center: PcbPointMm,
  radiusMm: number,
  count: number,
  turn: number,
): PcbPointMm[] {
  return Array.from({ length: count }, (_, i) => {
    const angle = turn + (2 * Math.PI * i) / count;
    return {
      x: center.x + radiusMm * Math.cos(angle),
      y: center.y + radiusMm * Math.sin(angle),
    };
  });
}

/** Filled copper (`[outer, ...holes]`), ready for many questions about single places. */
export interface FilledCopper {
  outer: readonly PcbPointMm[];
  bounds: RingBounds;
  holes: ReadonlyArray<{ ring: readonly PcbPointMm[]; bounds: RingBounds }>;
}

export function filledCopper([
  outer,
  ...holes
]: ReadonlyArray<readonly PcbPointMm[]>): FilledCopper {
  return {
    outer: outer!,
    bounds: boundsOfPoints(outer!),
    holes: holes.map((ring) => ({ ring, bounds: boundsOfPoints(ring) })),
  };
}

/** Whether the copper covers the whole disc. */
export function copperCovers(
  { outer, bounds, holes }: FilledCopper,
  at: PcbPointMm,
  radiusMm: number,
): boolean {
  return (
    boundsContainPoint(bounds, at, 0) &&
    pointInPolygon(at, outer) &&
    !nearRing(outer, at, radiusMm) &&
    !holes.some(
      (hole) =>
        boundsContainPoint(hole.bounds, at, radiusMm) &&
        (pointInPolygon(at, hole.ring) || nearRing(hole.ring, at, radiusMm)),
    )
  );
}
