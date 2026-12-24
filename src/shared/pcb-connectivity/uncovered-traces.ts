/**
 * The traces of a board without the stretches that lie wholly inside another
 * trace of the same net and layer. The copper stays exactly the same, and every
 * piece of it is there once: a network of resistors would otherwise count a
 * trace that was laid twice as two conductors side by side, with half the
 * resistance. `TRACE_OVERLAP` reports the same fact as a finding (DFM contract
 * 11 §5.7); the path model does not know it (SI contract 14 §10).
 *
 * Traces that only partly cover each other stay as they are.
 */
import type { PcbPointMm, PcbTrace } from "../../sdks/designer";
import { segmentSublevelInterval } from "../pcb-geometry/segment-sublevel";
import { GEOM_EPS_MM } from "../pcb-geometry/tolerance";
import { subPolyline } from "./net-path-graph";
import type { JunctionInterval } from "./net-path-types";
import { boundsOverlap } from "./touch";
import { mergeIntervals, segmentBounds, traceArc } from "./trace-arc";

const NM_PER_MM = 1e6;

interface Laid {
  a: PcbPointMm;
  b: PcbPointMm;
  halfWidthMm: number;
  bounds: ReturnType<typeof segmentBounds>;
}

export function uncoveredTraces(traces: readonly PcbTrace[]): PcbTrace[] {
  const laidOn = new Map<string, Laid[]>();
  const kept = new Map<string, PcbTrace[]>();
  // The widest first, so that a narrow trace is looked for in all that can hold it.
  for (const trace of [...traces].sort((a, b) => b.widthMm - a.widthMm)) {
    const place = JSON.stringify([trace.netId, trace.layer]);
    const laid = laidOn.get(place) ?? [];
    laidOn.set(place, laid);
    const halfWidthMm = trace.widthMm / 2;
    const arc = traceArc(
      trace.pointsNm.map(({ x, y }) => ({
        x: x / NM_PER_MM,
        y: y / NM_PER_MM,
      })),
    );
    const covered: JunctionInterval[] = [];
    for (let i = 0; i + 1 < arc.points.length; i += 1) {
      const [a, b] = [arc.points[i]!, arc.points[i + 1]!];
      const bounds = segmentBounds(a, b, halfWidthMm);
      for (const other of laid) {
        if (!boundsOverlap(bounds, other.bounds, GEOM_EPS_MM)) continue;
        const span = segmentSublevelInterval(
          a,
          b,
          { kind: "segment", a: other.a, b: other.b },
          other.halfWidthMm - halfWidthMm + GEOM_EPS_MM,
        );
        if (span)
          covered.push({
            s0: arc.prefix[i]! + span.s0,
            s1: arc.prefix[i]! + span.s1,
          });
      }
      laid.push({ a, b, halfWidthMm, bounds });
    }
    // Shorter than the trace is wide, it is a joint or a crossing.
    const gone = mergeIntervals(covered).filter(
      ({ s0, s1 }) => s1 - s0 > trace.widthMm,
    );
    const edges = [0, ...gone.flatMap(({ s0, s1 }) => [s0, s1]), arc.lengthMm];
    const rest: PcbTrace[] = gone.length ? [] : [trace];
    for (let i = 0; gone.length && i < edges.length; i += 2) {
      const [s0, s1] = [edges[i]!, edges[i + 1]!];
      if (s1 - s0 <= GEOM_EPS_MM) continue;
      rest.push({
        ...trace,
        id: `${trace.id}#${i / 2}`,
        pointsNm: subPolyline(arc, s0, s1).map(({ x, y }) => ({
          x: Math.round(x * NM_PER_MM),
          y: Math.round(y * NM_PER_MM),
        })),
      });
    }
    kept.set(trace.id, rest);
  }
  return traces.flatMap(({ id }) => kept.get(id)!);
}
