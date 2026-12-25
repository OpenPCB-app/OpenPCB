import type { PcbCopperLayerId } from "../../sdks/designer";
import {
  polylineLength,
  segmentToSegmentDistance,
  simplifyCollinearPath,
} from "../pcb-geometry/pcb-trace-geometry";
import { buildU } from "./meander";
import type { PointNm, RouteMode } from "./types";

/**
 * Adds length to straight pieces of track, wherever a caller says a bend fits.
 *
 * `u`     - the meander of `meander.ts`: legs `spacing` apart, on both sides.
 * `tooth` - out at 45° and straight back: little length, and no part of it runs
 *           beside a neighbour at another distance, so a pair stays coupled.
 */
export type BendShape = "u" | "tooth";

/** A straight piece of a track that may take bends. */
export interface TuneRun {
  traceId: string;
  layer: PcbCopperLayerId;
  mode: RouteMode;
  /** The piece lies between the points `segment` and `segment + 1` of the track. */
  segment: number;
  a: PointNm;
  b: PointNm;
  /** The part that may change, as distances from `a` in nm. */
  fromNm: number;
  toNm: number;
}

export interface Bend {
  run: TuneRun;
  /** From the track out and back to it. */
  points: PointNm[];
}

export interface BendRequest {
  runs: readonly TuneRun[];
  extraNm: number;
  shape: BendShape;
  amplitudeNm: number;
  minAmplitudeNm: number;
  /** `u`: distance between two legs. `tooth`: straight track between two teeth. */
  spacingNm: number;
  /** Centre distance that bends of different runs keep. */
  apartNm: number;
  /** Bends of an earlier request that stay. */
  placed?: readonly Bend[];
  fits(run: TuneRun, points: readonly PointNm[]): boolean;
}

interface Slot {
  run: TuneRun;
  amplitude: number;
  shape(amplitude: number): PointNm[];
}

const gainOf = (points: readonly PointNm[]): number =>
  polylineLength(points) - polylineLength([points[0]!, points.at(-1)!]);

/** Integer steps along a run: 1 nm on an axis, √2 nm on a diagonal; null at any other angle. */
function stepOf(run: TuneRun): { u: PointNm; length: number } | null {
  const [dx, dy] = [run.b.x - run.a.x, run.b.y - run.a.y];
  const axis = (dx === 0) !== (dy === 0);
  const diagonal = dx !== 0 && Math.abs(dx) === Math.abs(dy);
  if (!axis && !(diagonal && run.mode === "manhattan-45")) return null;
  return {
    u: { x: Math.sign(dx), y: Math.sign(dy) },
    length: axis ? 1 : Math.SQRT2,
  };
}

/**
 * Bends along the runs in the order given, each as large as fits, until they add
 * `extraNm`; the last ones are then made smaller, so that the sum is met to a
 * few nm. A smaller `gainNm` is all there is room for; a larger one means that
 * even one bend of the least size adds too much.
 */
export function placeBends(request: BendRequest): {
  bends: Bend[];
  gainNm: number;
} {
  const slots: Slot[] = [];
  const placed = request.placed ?? [];
  const taken: Bend[] = [];
  let gainNm = 0;
  for (const run of request.runs) {
    const step = stepOf(run);
    if (!step || (request.shape === "tooth" && run.mode !== "manhattan-45"))
      continue;
    const { u, length } = step;
    const steps = (nm: number) => Math.max(1, Math.round(nm / length));
    const [spacing, most, least] = [
      steps(request.spacingNm),
      steps(request.amplitudeNm),
      steps(request.minAmplitudeNm),
    ];
    const end = Math.floor(run.toNm / length);
    const near = (bend: Bend, points: readonly PointNm[]) =>
      bend.run.layer === run.layer &&
      closerThan(bend.points, points, request.apartNm);
    const clear = (points: readonly PointNm[]) =>
      request.fits(run, points) &&
      !placed.some((bend) => near(bend, points)) &&
      !taken.some((bend) => bend.run !== run && near(bend, points));
    let last = { side: -1, end: -Infinity };
    let t = Math.ceil(run.fromNm / length);
    while (gainNm < request.extraNm && t < end) {
      let best: { side: number; slot: Slot; base: number } | null = null;
      for (const side of [-last.side, last.side]) {
        // Two legs on the same side would touch without a piece of straight track between them.
        if (side === last.side && t < last.end + spacing) continue;
        const origin = { x: run.a.x + u.x * t, y: run.a.y + u.y * t };
        const n = { x: -u.y * side, y: u.x * side };
        const shape =
          request.shape === "u"
            ? (amplitude: number) =>
                buildU(origin, u, n, spacing, amplitude, run.mode)
            : (amplitude: number) => [
                origin,
                {
                  x: origin.x + (u.x + n.x) * amplitude,
                  y: origin.y + (u.y + n.y) * amplitude,
                },
                {
                  x: origin.x + 2 * u.x * amplitude,
                  y: origin.y + 2 * u.y * amplitude,
                },
              ];
        const room =
          request.shape === "u"
            ? t + spacing <= end
              ? most
              : 0
            : Math.min(most, Math.floor((end - t) / 2));
        const amplitude =
          room < least
            ? 0
            : largest(least, room, (value) => clear(shape(value)));
        if (amplitude && (!best || amplitude > best.slot.amplitude * 1.33)) {
          best = {
            side,
            slot: { run, amplitude, shape },
            base: request.shape === "u" ? spacing : 2 * amplitude,
          };
        }
      }
      if (!best) {
        t += Math.max(1, Math.floor(spacing / 4));
        continue;
      }
      const points = best.slot.shape(best.slot.amplitude);
      slots.push(best.slot);
      taken.push({ run, points });
      gainNm += gainOf(points);
      last = { side: best.side, end: t + best.base };
      t = last.end + (request.shape === "tooth" ? spacing : 0);
    }
  }
  // Take away what is too much, from the last bend on; none gets smaller than the least.
  for (const slot of [...slots].reverse()) {
    const over = gainNm - request.extraNm;
    if (over <= 0) break;
    const was = gainOf(slot.shape(slot.amplitude));
    const least = Math.max(
      1,
      Math.round(request.minAmplitudeNm / stepOf(slot.run)!.length),
    );
    slot.amplitude = smallest(
      least,
      slot.amplitude,
      (value) => gainOf(slot.shape(value)) >= was - over,
    );
    gainNm += gainOf(slot.shape(slot.amplitude)) - was;
  }
  return {
    bends: slots.map((slot) => ({
      run: slot.run,
      points: slot.shape(slot.amplitude),
    })),
    gainNm,
  };
}

/** The points of a track with its bends in place. */
export function withBends(
  pointsNm: readonly PointNm[],
  bends: readonly Bend[],
): PointNm[] {
  const out: PointNm[] = [];
  pointsNm.forEach((point, segment) => {
    out.push(point);
    const from = (bend: Bend) =>
      Math.abs(bend.points[0]!.x - point.x) +
      Math.abs(bend.points[0]!.y - point.y);
    for (const bend of bends
      .filter((item) => item.run.segment === segment)
      .sort((a, b) => from(a) - from(b)))
      out.push(...bend.points);
  });
  return simplifyCollinearPath(
    out.filter(
      (point, i) =>
        i === 0 || point.x !== out[i - 1]!.x || point.y !== out[i - 1]!.y,
    ),
  );
}

/** Largest value that passes, for a test that a smaller value passes more easily; 0 = none. */
function largest(
  least: number,
  most: number,
  passes: (value: number) => boolean,
): number {
  if (passes(most)) return most;
  if (!passes(least)) return 0;
  let [low, high] = [least, most];
  while (high - low > Math.max(1, low / 64)) {
    const middle = Math.floor((low + high) / 2);
    if (passes(middle)) low = middle;
    else high = middle;
  }
  return low;
}

function smallest(
  least: number,
  most: number,
  passes: (value: number) => boolean,
): number {
  let [low, high] = [least, most];
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (passes(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}

function closerThan(
  a: readonly PointNm[],
  b: readonly PointNm[],
  limit: number,
): boolean {
  for (let i = 1; i < a.length; i += 1) {
    for (let j = 1; j < b.length; j += 1) {
      if (segmentToSegmentDistance(a[i - 1]!, a[i]!, b[j - 1]!, b[j]!) < limit)
        return true;
    }
  }
  return false;
}
