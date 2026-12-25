import type { PcbPointMm } from "../../../sdks/designer";

/**
 * Integer-nanometre geometry of the router. A shape is a core (point, polyline
 * or polygon) plus a radius, so a circle, an oval, a rounded rectangle, a track
 * and a board edge are all exact, at any rotation.
 */
export const NM = 1_000_000;

/** Below this a gap counts as met; under the DRC tolerance of half a nm. */
const TOUCH_NM = 0.4;

export interface NmShape {
  xs: Float64Array;
  ys: Float64Array;
  /** The core is a filled polygon rather than a point or a polyline. */
  closed: boolean;
  convex: boolean;
  radius: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function toNm(mm: number): number {
  return Math.round(mm * NM);
}

export function makeShape(
  pointsMm: readonly PcbPointMm[],
  radiusMm: number,
  closed: boolean,
): NmShape {
  const n = pointsMm.length;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const x = pointsMm[i]!.x * NM;
    const y = pointsMm[i]!.y * NM;
    xs[i] = x;
    ys[i] = y;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const filled = closed && n >= 3;
  return {
    xs,
    ys,
    closed: filled,
    convex: !filled || isConvex(xs, ys),
    radius: radiusMm * NM,
    minX,
    minY,
    maxX,
    maxY,
  };
}

function isConvex(xs: Float64Array, ys: Float64Array): boolean {
  const n = xs.length;
  let sign = 0;
  for (let i = 0; i < n; i += 1) {
    const j = (i + 1) % n;
    const k = (i + 2) % n;
    const cross =
      (xs[j]! - xs[i]!) * (ys[k]! - ys[j]!) -
      (ys[j]! - ys[i]!) * (xs[k]! - xs[j]!);
    if (Math.abs(cross) < 1) continue;
    if (sign === 0) sign = Math.sign(cross);
    else if (sign !== Math.sign(cross)) return false;
  }
  return true;
}

function pointSegmentSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSq = dx * dx + dy * dy;
  let t = lengthSq > 0 ? ((px - ax) * dx + (py - ay) * dy) / lengthSq : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const ex = ax + t * dx - px;
  const ey = ay + t * dy - py;
  return ex * ex + ey * ey;
}

export function segmentSegmentSq(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  const o1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const o2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
  const o3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
  const o4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
  if (o1 * o2 < 0 && o3 * o4 < 0) return 0;
  return Math.min(
    pointSegmentSq(ax, ay, cx, cy, dx, dy),
    pointSegmentSq(bx, by, cx, cy, dx, dy),
    pointSegmentSq(cx, cy, ax, ay, bx, by),
    pointSegmentSq(dx, dy, ax, ay, bx, by),
  );
}

export function insidePolygon(shape: NmShape, x: number, y: number): boolean {
  const { xs, ys } = shape;
  let inside = false;
  for (let i = 0, j = xs.length - 1; i < xs.length; j = i, i += 1) {
    if (
      ys[i]! > y !== ys[j]! > y &&
      x < ((xs[j]! - xs[i]!) * (y - ys[i]!)) / (ys[j]! - ys[i]!) + xs[i]!
    ) {
      inside = !inside;
    }
  }
  return inside;
}

/** True when the segment comes closer to the shape's CORE than `reach`. */
export function segmentWithin(
  shape: NmShape,
  reach: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): boolean {
  if (
    Math.max(ax, bx) < shape.minX - reach ||
    Math.min(ax, bx) > shape.maxX + reach ||
    Math.max(ay, by) < shape.minY - reach ||
    Math.min(ay, by) > shape.maxY + reach
  ) {
    return false;
  }
  if (shape.closed && insidePolygon(shape, ax, ay)) return true;
  const { xs, ys } = shape;
  const n = xs.length;
  const limit = reach - TOUCH_NM;
  if (limit <= 0) return false;
  const limitSq = limit * limit;
  if (n === 1) return pointSegmentSq(xs[0]!, ys[0]!, ax, ay, bx, by) < limitSq;
  const last = shape.closed ? n : n - 1;
  for (let i = 0; i < last; i += 1) {
    const j = i + 1 === n ? 0 : i + 1;
    if (
      segmentSegmentSq(ax, ay, bx, by, xs[i]!, ys[i]!, xs[j]!, ys[j]!) < limitSq
    ) {
      return true;
    }
  }
  return false;
}

/** Distance from a point to the shape's copper; zero inside it. */
export function pointShapeDistance(
  shape: NmShape,
  x: number,
  y: number,
): number {
  if (shape.closed && insidePolygon(shape, x, y)) return 0;
  const { xs, ys } = shape;
  const n = xs.length;
  let best = Infinity;
  if (n === 1) best = (xs[0]! - x) ** 2 + (ys[0]! - y) ** 2;
  const last = shape.closed ? n : n - 1;
  for (let i = 0; i < last; i += 1) {
    const j = i + 1 === n ? 0 : i + 1;
    best = Math.min(best, pointSegmentSq(x, y, xs[i]!, ys[i]!, xs[j]!, ys[j]!));
  }
  return Math.max(0, Math.sqrt(best) - shape.radius);
}

/** The grid as the raster needs it. */
export interface RasterGrid {
  step: number;
  originX: number;
  originY: number;
  width: number;
  height: number;
}

/** Cells `from … to` (inclusive, one row). */
export type RunVisitor = (from: number, to: number) => void;

let rowLo = 0;
let rowHi = 0;

/** Widens `rowLo … rowHi` by the part of row `y` within `r` of segment a→b. */
function widenByCapsule(
  y: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  r: number,
): void {
  const da = y - ay;
  if (Math.abs(da) < r) {
    const half = Math.sqrt(r * r - da * da);
    if (ax - half < rowLo) rowLo = ax - half;
    if (ax + half > rowHi) rowHi = ax + half;
  }
  const db = y - by;
  if (Math.abs(db) < r) {
    const half = Math.sqrt(r * r - db * db);
    if (bx - half < rowLo) rowLo = bx - half;
    if (bx + half > rowHi) rowHi = bx + half;
  }
  const dx = bx - ax;
  const dy = by - ay;
  const length = Math.sqrt(dx * dx + dy * dy);
  if (length === 0) return;
  // The strip: 0 ≤ along ≤ length and |across| < r, both linear in x.
  let lo = -Infinity;
  let hi = Infinity;
  const ux = dx / length;
  const uy = dy / length;
  if (Math.abs(ux) > 1e-12) {
    const x0 = ax - (da * uy) / ux;
    const x1 = ax + (length - da * uy) / ux;
    lo = Math.max(lo, Math.min(x0, x1));
    hi = Math.min(hi, Math.max(x0, x1));
  } else if (da * uy < 0 || da * uy > length) {
    return;
  }
  if (Math.abs(uy) > 1e-12) {
    const x0 = ax + (da * ux - r) / uy;
    const x1 = ax + (da * ux + r) / uy;
    lo = Math.max(lo, Math.min(x0, x1));
    hi = Math.min(hi, Math.max(x0, x1));
  } else if (Math.abs(da) >= r) {
    return;
  }
  if (lo > hi) return;
  if (lo < rowLo) rowLo = lo;
  if (hi > rowHi) rowHi = hi;
}

function emitRow(grid: RasterGrid, iy: number, visit: RunVisitor): void {
  if (rowLo > rowHi) return;
  let x0 = Math.ceil((rowLo - grid.originX) / grid.step);
  let x1 = Math.floor((rowHi - grid.originX) / grid.step);
  if (x0 < 0) x0 = 0;
  if (x1 >= grid.width) x1 = grid.width - 1;
  if (x0 <= x1) visit(iy * grid.width + x0, iy * grid.width + x1);
}

function rowRange(
  grid: RasterGrid,
  minY: number,
  maxY: number,
): [number, number] {
  return [
    Math.max(0, Math.ceil((minY - grid.originY) / grid.step)),
    Math.min(grid.height - 1, Math.floor((maxY - grid.originY) / grid.step)),
  ];
}

export function rasterCapsule(
  grid: RasterGrid,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  reach: number,
  visit: RunVisitor,
): void {
  const r = reach - TOUCH_NM;
  if (r <= 0) return;
  const [y0, y1] = rowRange(grid, Math.min(ay, by) - r, Math.max(ay, by) + r);
  for (let iy = y0; iy <= y1; iy += 1) {
    rowLo = Infinity;
    rowHi = -Infinity;
    widenByCapsule(grid.originY + iy * grid.step, ax, ay, bx, by, r);
    emitRow(grid, iy, visit);
  }
}

/**
 * A track between two neighbouring nodes can pass a CORNER closer than both
 * nodes are: up to `reach − sqrt(reach² − step²/2)`. Nodes are therefore kept
 * this much further from every corner, and from nothing else.
 */
export function cornerReach(grid: RasterGrid, reach: number): number {
  return Math.sqrt(reach * reach + (grid.step * grid.step) / 2);
}

/** Every node from which a disc of `reach` would touch the shape's core. */
export function rasterShape(
  grid: RasterGrid,
  shape: NmShape,
  reach: number,
  visit: RunVisitor,
): void {
  const { xs, ys } = shape;
  const n = xs.length;
  const corner = cornerReach(grid, reach);
  for (let i = 0; i < n; i += 1) {
    rasterCapsule(grid, xs[i]!, ys[i]!, xs[i]!, ys[i]!, corner, visit);
  }
  if (n < 2) return;
  const r = reach - TOUCH_NM;
  const edges = shape.closed ? n : n - 1;
  if (!shape.closed || !shape.convex) {
    for (let i = 0; i < edges; i += 1) {
      const j = i + 1 === n ? 0 : i + 1;
      rasterCapsule(grid, xs[i]!, ys[i]!, xs[j]!, ys[j]!, reach, visit);
    }
    if (shape.closed) rasterInterior(grid, [shape], visit);
    return;
  }
  const [y0, y1] = rowRange(grid, shape.minY - r, shape.maxY + r);
  for (let iy = y0; iy <= y1; iy += 1) {
    const y = grid.originY + iy * grid.step;
    rowLo = Infinity;
    rowHi = -Infinity;
    for (let i = 0; i < edges; i += 1) {
      const j = i + 1 === n ? 0 : i + 1;
      if (r > 0) widenByCapsule(y, xs[i]!, ys[i]!, xs[j]!, ys[j]!, r);
      const yi = ys[i]!;
      const yj = ys[j]!;
      if (yi > y !== yj > y) {
        const x = xs[i]! + ((y - yi) * (xs[j]! - xs[i]!)) / (yj - yi);
        if (x < rowLo) rowLo = x;
        if (x > rowHi) rowHi = x;
      }
    }
    emitRow(grid, iy, visit);
  }
}

/** Nodes on the shape's own copper. */
export function rasterCopper(
  grid: RasterGrid,
  shape: NmShape,
  visit: RunVisitor,
): void {
  const { xs, ys } = shape;
  const n = xs.length;
  const edges = n === 1 ? 1 : shape.closed ? n : n - 1;
  for (let i = 0; i < edges; i += 1) {
    const j = (i + 1) % n;
    rasterCapsule(grid, xs[i]!, ys[i]!, xs[j]!, ys[j]!, shape.radius, visit);
  }
  if (shape.closed) rasterInterior(grid, [shape], visit);
}

/** Even-odd interior of one outer ring and its holes. */
export function rasterInterior(
  grid: RasterGrid,
  rings: readonly NmShape[],
  visit: RunVisitor,
): void {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const ring of rings) {
    minY = Math.min(minY, ring.minY);
    maxY = Math.max(maxY, ring.maxY);
  }
  const [y0, y1] = rowRange(grid, minY, maxY);
  const crossings: number[] = [];
  for (let iy = y0; iy <= y1; iy += 1) {
    const y = grid.originY + iy * grid.step;
    crossings.length = 0;
    for (const { xs, ys } of rings) {
      for (let i = 0, j = xs.length - 1; i < xs.length; j = i, i += 1) {
        if (ys[i]! > y === ys[j]! > y) continue;
        crossings.push(
          xs[i]! + ((y - ys[i]!) * (xs[j]! - xs[i]!)) / (ys[j]! - ys[i]!),
        );
      }
    }
    crossings.sort((a, b) => a - b);
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      rowLo = crossings[i]!;
      rowHi = crossings[i + 1]!;
      emitRow(grid, iy, visit);
    }
  }
}
