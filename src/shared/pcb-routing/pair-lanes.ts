import { DIR_X, DIR_Y } from "./autoroute/grid";
import type { PointNm } from "./types";

/**
 * The two tracks of a differential pair, built from straight lines at
 * multiples of 45° beside one centre line. Every corner is the crossing of two
 * lines 45° apart, so all points are whole nanometres and the gap is the same
 * on straights and in corners.
 */
export interface Line {
  at: PointNm;
  /** Direction `dir`·45°, counter-clockwise from +x. */
  dir: number;
}

/** 1 = left of the direction of travel, -1 = right. */
export type Side = 1 | -1;

/** All in nm, from the centre line. */
export interface LaneSizes {
  /** To each track. */
  half: number;
  /** To each via where both are side by side. */
  viaHalf: number;
  /** From a via to the other track that passes it. */
  passing: number;
  /** To each via along the way where both stand one behind the other. */
  swapHalf: number;
}

/**
 * `beside` - both vias side by side: the tracks keep their sides.
 * `swap`   - the vias one behind the other: the tracks change sides.
 */
export type ViaKind = "beside" | "swap";

/** A grid step along a direction is this long, in steps along an axis. */
export const stepLength = (dir: number): number => (dir & 1 ? Math.SQRT2 : 1);

export const reversed = ({ at, dir }: Line): Line => ({
  at,
  dir: (dir + 4) & 7,
});

/** `along` and `left` in steps of the direction. */
export function move({ at, dir }: Line, along: number, left: number): PointNm {
  const [ux, uy] = [DIR_X[dir & 7]!, DIR_Y[dir & 7]!];
  return {
    x: at.x + ux * along - uy * left,
    y: at.y + uy * along + ux * left,
  };
}

/** Where a point lies seen from a line, in steps of its direction. */
export function locate({ at, dir }: Line, point: PointNm) {
  const [ux, uy] = [DIR_X[dir & 7]!, DIR_Y[dir & 7]!];
  const [dx, dy] = [point.x - at.x, point.y - at.y];
  const square = ux * ux + uy * uy;
  return {
    along: (dx * ux + dy * uy) / square,
    left: (dy * ux - dx * uy) / square,
  };
}

/** Whole nanometres when the lines are 45° apart. */
export function crossing(a: Line, b: Line): PointNm {
  const [ux, uy] = [DIR_X[a.dir & 7]!, DIR_Y[a.dir & 7]!];
  const [vx, vy] = [DIR_X[b.dir & 7]!, DIR_Y[b.dir & 7]!];
  const t =
    ((b.at.x - a.at.x) * vy - (b.at.y - a.at.y) * vx) / (ux * vy - uy * vx);
  return { x: a.at.x + ux * t, y: a.at.y + uy * t };
}

/** Along the lines from `start` on the first to `end` on the last; null when a piece would run backwards. */
export function trackAlong(
  start: PointNm,
  lines: readonly Line[],
  end: PointNm,
): PointNm[] | null {
  const points = [start];
  lines.forEach((line, i) => {
    const next = lines[i + 1];
    points.push(next ? crossing(line, next) : end);
  });
  const runsForward = lines.every(
    ({ dir }, i) => locate({ at: points[i]!, dir }, points[i + 1]!).along > 0,
  );
  return runsForward ? points : null;
}

export function laneLine(center: Line, side: Side, { half }: LaneSizes): Line {
  const left = side * Math.ceil(half / stepLength(center.dir));
  return { at: move(center, 0, left), dir: center.dir };
}

/** How far a via change reaches along the centre line, to each side, in nm. */
export function viaReachNm(
  kind: ViaKind,
  { half, viaHalf, passing, swapHalf }: LaneSizes,
): number {
  return kind === "beside"
    ? Math.max(0, viaHalf - half)
    : swapHalf + PAST_VIA * passing + Math.max(0, passing - half);
}

/** A track that turns by 45° this far before a via, in units of the distance it keeps, never comes closer. */
const PAST_VIA = Math.SQRT2 - 1;

/** The track on one side through a via change at `center`. */
export function throughVia(
  kind: ViaKind,
  center: Line,
  side: Side,
  sizes: LaneSizes,
): { before: Line[]; via: PointNm; after: Line[]; side: Side } {
  const { dir } = center;
  const steps = (nm: number) => Math.ceil(nm / stepLength(dir));
  const half = steps(sizes.half);
  if (kind === "beside") {
    const out = steps(sizes.viaHalf);
    const via = move(center, 0, side * Math.max(half, out));
    const bends = out > half;
    return {
      before: bends ? [{ at: via, dir: (dir + side) & 7 }] : [],
      via,
      after: bends ? [{ at: via, dir: (dir - side) & 7 }] : [],
      side,
    };
  }
  const [half2, pass] = [steps(sizes.swapHalf), steps(sizes.passing)];
  const right = (dir - 1) & 7;
  const left = (dir + 1) & 7;
  const via = move(center, -side * half2, 0);
  const bends = pass > half;
  // The left track goes down first and passes the other via on the right; the right one passes the first via before it goes down.
  const past = { at: move(center, 0, -pass), dir };
  const from = half2 + steps(PAST_VIA * sizes.passing);
  return side === 1
    ? {
        before: [{ at: via, dir: right }],
        via,
        after: [
          { at: via, dir: right },
          ...(bends
            ? [past, { at: move(center, from, -pass), dir: left }]
            : []),
        ],
        side: -1,
      }
    : {
        before: [
          ...(bends
            ? [{ at: move(center, -from, -pass), dir: right }, past]
            : []),
          { at: via, dir: left },
        ],
        via,
        after: [{ at: via, dir: left }],
        side: 1,
      };
}

/** A sideways step below this is a rounding error, not a bend. */
const SAME_LINE_NM = 1_000;

/** From a pad straight out in `dir` for `straightNm`, then at 45° to the lane. */
export function fanOut(
  pad: PointNm,
  dir: number,
  lane: Line,
  straightNm: number,
): { start: PointNm; lines: Line[] } {
  const out = { at: pad, dir };
  const { left } = locate({ at: pad, dir }, lane.at);
  if (Math.abs(left) * stepLength(dir) < SAME_LINE_NM) {
    return { start: crossing(lane, { at: pad, dir: dir + 1 }), lines: [] };
  }
  // Not a nanometre further: what runs straight past the edge of the pads lies outside the gap.
  const bend = move(out, Math.floor(straightNm / stepLength(dir)), 0);
  return {
    start: pad,
    lines: [out, { at: bend, dir: (dir + Math.sign(left)) & 7 }],
  };
}
