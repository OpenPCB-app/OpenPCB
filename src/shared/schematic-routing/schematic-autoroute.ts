/**
 * Deterministic obstacle-aware Manhattan auto-router for schematic wires.
 *
 * Routes a pin-to-pin orthogonal polyline that avoids component bodies, with a
 * cheap→expensive escalation (straight → L → Hanan-grid A*) and a guaranteed
 * fallback. Pure and integer-only (no Date.now / Math.random / sqrt); A* cost
 * is a weighted integer (path length + a small fixed penalty per bend, so it
 * prefers fewer corners), with a deterministic tie-break in the frontier.
 *
 * The caller chooses the obstacle rectangles so that neither endpoint lies
 * strictly inside one (touching an edge is allowed), and escalates to fewer
 * obstacles when no route exists — see `routeWireAvoidingNets`.
 */

import { simplifyCollinearPath, type Point } from "./manhattan";

export interface Rect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Inflate a rectangle outward by `pad` nm. */
export function inflateRect(rect: Rect, pad: number): Rect {
  return {
    minX: rect.minX - pad,
    minY: rect.minY - pad,
    maxX: rect.maxX + pad,
    maxY: rect.maxY + pad,
  };
}

/**
 * Does an axis-aligned (orthogonal) segment cross the strict interior of `rect`?
 * Touching the boundary is allowed (so routing along an inflated edge is fine).
 */
function segmentHitsRect(a: Point, b: Point, rect: Rect): boolean {
  if (a.y === b.y) {
    const y = a.y;
    if (!(rect.minY < y && y < rect.maxY)) return false;
    const lo = Math.min(a.x, b.x);
    const hi = Math.max(a.x, b.x);
    return Math.max(lo, rect.minX) < Math.min(hi, rect.maxX);
  }
  if (a.x === b.x) {
    const x = a.x;
    if (!(rect.minX < x && x < rect.maxX)) return false;
    const lo = Math.min(a.y, b.y);
    const hi = Math.max(a.y, b.y);
    return Math.max(lo, rect.minY) < Math.min(hi, rect.maxY);
  }
  return false;
}

/** An axis-aligned segment a route may cross but never run along. */
export interface OverlapWall {
  a: Point;
  b: Point;
}

/** Do two orthogonal segments share more than a single point? */
function segmentsOverlap(a: Point, b: Point, wall: OverlapWall): boolean {
  const { a: c, b: d } = wall;
  if (a.y === b.y && c.y === d.y && a.y === c.y) {
    return (
      Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) <
      Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x))
    );
  }
  if (a.x === b.x && c.x === d.x && a.x === c.x) {
    return (
      Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)) <
      Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y))
    );
  }
  return false;
}

function segmentBlocked(
  a: Point,
  b: Point,
  rects: Rect[],
  walls: OverlapWall[],
): boolean {
  for (const rect of rects) if (segmentHitsRect(a, b, rect)) return true;
  for (const wall of walls) if (segmentsOverlap(a, b, wall)) return true;
  return false;
}

function pathBlocked(
  path: Point[],
  rects: Rect[],
  walls: OverlapWall[],
): boolean {
  for (let i = 1; i < path.length; i += 1) {
    if (segmentBlocked(path[i - 1]!, path[i]!, rects, walls)) return true;
  }
  return false;
}

const MAX_LATTICE_LINES = 160; // per axis — bounds A* to a tractable grid (raised
// for the denser lattice once wires + primitives are obstacles)
const BEND_PENALTY_NM = 1_000_000; // 1 mm — prefer fewer corners over marginal length

function sortedUnique(values: number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

interface OpenState {
  ix: number;
  iy: number;
  dir: number;
  g: number;
  f: number;
  /** Insertion order — the last tie-break, so the search is deterministic. */
  seq: number;
}

/** Lower f, then lower g, then row, then column, then first inserted. */
function comesBefore(a: OpenState, b: OpenState): boolean {
  if (a.f !== b.f) return a.f < b.f;
  if (a.g !== b.g) return a.g < b.g;
  if (a.iy !== b.iy) return a.iy < b.iy;
  if (a.ix !== b.ix) return a.ix < b.ix;
  return a.seq < b.seq;
}

/** Binary min-heap frontier: an unroutable target makes the search visit the
 *  whole lattice, on every pointer move of a live preview. */
class Frontier {
  private readonly items: OpenState[] = [];

  push(item: OpenState): void {
    const { items } = this;
    items.push(item);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!comesBefore(items[index]!, items[parent]!)) break;
      [items[index], items[parent]] = [items[parent]!, items[index]!];
      index = parent;
    }
  }

  pop(): OpenState | undefined {
    const { items } = this;
    const top = items[0];
    const last = items.pop();
    if (top === undefined || last === undefined || items.length === 0)
      return top;
    items[0] = last;
    let index = 0;
    for (;;) {
      const left = 2 * index + 1;
      const right = left + 1;
      let best = index;
      if (left < items.length && comesBefore(items[left]!, items[best]!))
        best = left;
      if (right < items.length && comesBefore(items[right]!, items[best]!))
        best = right;
      if (best === index) return top;
      [items[index], items[best]] = [items[best]!, items[index]!];
      index = best;
    }
  }
}

/**
 * A* over the Hanan (escape-point) lattice: candidate lines are the endpoint
 * coordinates plus every obstacle edge. This lattice provably contains an
 * optimal min-length / min-bend rectilinear path around axis-aligned
 * rectangles. Returns null if no clean route is found within the caps.
 */
function hananRoute(
  source: Point,
  target: Point,
  rects: Rect[],
  walls: OverlapWall[],
  wallPitchNm: number,
  bounds: Rect | undefined,
): Point[] | null {
  // A wall is walked beside, one pitch off, never along.
  const wallXs = walls.flatMap(({ a, b }) =>
    a.x === b.x ? [a.x - wallPitchNm, a.x + wallPitchNm] : [],
  );
  const wallYs = walls.flatMap(({ a, b }) =>
    a.y === b.y ? [a.y - wallPitchNm, a.y + wallPitchNm] : [],
  );
  const xs = sortedUnique([
    source.x,
    target.x,
    ...rects.flatMap((r) => [r.minX, r.maxX]),
    ...wallXs,
  ]).filter((x) => !bounds || (x >= bounds.minX && x <= bounds.maxX));
  const ys = sortedUnique([
    source.y,
    target.y,
    ...rects.flatMap((r) => [r.minY, r.maxY]),
    ...wallYs,
  ]).filter((y) => !bounds || (y >= bounds.minY && y <= bounds.maxY));
  if (xs.length > MAX_LATTICE_LINES || ys.length > MAX_LATTICE_LINES)
    return null;

  const xi = (x: number) => xs.indexOf(x);
  const yi = (y: number) => ys.indexOf(y);
  const nodeId = (ix: number, iy: number) => iy * xs.length + ix;

  const startIx = xi(source.x);
  const startIy = yi(source.y);
  const goalIx = xi(target.x);
  const goalIy = yi(target.y);
  if (startIx < 0 || startIy < 0 || goalIx < 0 || goalIy < 0) return null;

  // State = (node, incomingDir). dir: 0 none, 1 H, 2 V.
  const stateKey = (node: number, dir: number) => node * 3 + dir;
  const heuristic = (ix: number, iy: number) =>
    Math.abs(xs[ix]! - target.x) + Math.abs(ys[iy]! - target.y);

  const startState = stateKey(nodeId(startIx, startIy), 0);
  const gScore = new Map<number, number>([[startState, 0]]);
  const cameFrom = new Map<number, { state: number; ix: number; iy: number }>();
  const open = new Frontier();
  let seq = 0;
  open.push({
    ix: startIx,
    iy: startIy,
    dir: 0,
    g: 0,
    f: heuristic(startIx, startIy),
    seq: seq++,
  });
  let expansions = 0;
  const MAX_EXPANSIONS = 120_000;

  for (let cur = open.pop(); cur !== undefined; cur = open.pop()) {
    if (expansions++ > MAX_EXPANSIONS) return null;
    const curState = stateKey(nodeId(cur.ix, cur.iy), cur.dir);
    if (cur.ix === goalIx && cur.iy === goalIy) {
      // Reconstruct.
      const pts: Point[] = [];
      let s: number | undefined = curState;
      let cx = cur.ix;
      let cy = cur.iy;
      while (s !== undefined) {
        pts.push({ x: xs[cx]!, y: ys[cy]! });
        const prev = cameFrom.get(s);
        if (!prev) break;
        s = prev.state;
        cx = prev.ix;
        cy = prev.iy;
      }
      pts.reverse();
      return simplifyCollinearPath(pts);
    }
    if ((gScore.get(curState) ?? Infinity) < cur.g) continue;

    const neighbors: Array<{ ix: number; iy: number; dir: number }> = [];
    if (cur.ix + 1 < xs.length)
      neighbors.push({ ix: cur.ix + 1, iy: cur.iy, dir: 1 });
    if (cur.ix - 1 >= 0) neighbors.push({ ix: cur.ix - 1, iy: cur.iy, dir: 1 });
    if (cur.iy + 1 < ys.length)
      neighbors.push({ ix: cur.ix, iy: cur.iy + 1, dir: 2 });
    if (cur.iy - 1 >= 0) neighbors.push({ ix: cur.ix, iy: cur.iy - 1, dir: 2 });

    const from: Point = { x: xs[cur.ix]!, y: ys[cur.iy]! };
    for (const nb of neighbors) {
      const to: Point = { x: xs[nb.ix]!, y: ys[nb.iy]! };
      if (segmentBlocked(from, to, rects, walls)) continue;
      const stepLen = Math.abs(to.x - from.x) + Math.abs(to.y - from.y);
      const bend = cur.dir !== 0 && cur.dir !== nb.dir ? BEND_PENALTY_NM : 0;
      const ng = cur.g + stepLen + bend;
      const nState = stateKey(nodeId(nb.ix, nb.iy), nb.dir);
      if (ng < (gScore.get(nState) ?? Infinity)) {
        gScore.set(nState, ng);
        cameFrom.set(nState, { state: curState, ix: cur.ix, iy: cur.iy });
        open.push({
          ix: nb.ix,
          iy: nb.iy,
          dir: nb.dir,
          g: ng,
          f: ng + heuristic(nb.ix, nb.iy),
          seq: seq++,
        });
      }
    }
  }
  return null;
}

export interface SchematicRouteResult {
  points: Point[];
  /** False when every escalation failed and the returned HV L-bend is a
   *  known-colliding fallback (audit §4.4) — surface it, don't hide it. */
  clean: boolean;
  /** True when the returned path touches a connection point of a net that
   *  neither endpoint is on. Committing it would short the nets: refuse it. */
  joinsForeignNet?: boolean;
}

/**
 * Route source→target as an obstacle-avoiding Manhattan polyline.
 * Escalates straight → L (HV then VH) → Hanan A*. Falls back to the HV L-bend
 * (today's default) when no clean route exists, so it is never worse than the
 * naive router; `clean: false` marks that fallback.
 */
export function routeSchematicWireDetailed(input: {
  source: Point;
  target: Point;
  obstacles: Rect[];
  /** Segments the route may cross but not run along. */
  overlapWalls?: OverlapWall[];
  /** How far beside an overlap wall the route may run. */
  wallPitchNm?: number;
  /** Region the route may use. Pass the one `obstacles` was collected in:
   *  outside it the router would run over things nobody told it about. */
  bounds?: Rect;
}): SchematicRouteResult {
  const { source, target, obstacles } = input;
  const walls = input.overlapWalls ?? [];
  if (source.x === target.x && source.y === target.y) {
    return { points: [source, target], clean: true };
  }

  if (source.x === target.x || source.y === target.y) {
    const straight = [source, target];
    if (!pathBlocked(straight, obstacles, walls)) {
      return { points: straight, clean: true };
    }
  }

  const hv = simplifyCollinearPath([
    source,
    { x: target.x, y: source.y },
    target,
  ]);
  if (!pathBlocked(hv, obstacles, walls)) return { points: hv, clean: true };

  const vh = simplifyCollinearPath([
    source,
    { x: source.x, y: target.y },
    target,
  ]);
  if (!pathBlocked(vh, obstacles, walls)) return { points: vh, clean: true };

  const routed = hananRoute(
    source,
    target,
    obstacles,
    walls,
    input.wallPitchNm ?? 0,
    input.bounds,
  );
  if (routed && routed.length >= 2) return { points: routed, clean: true };

  return { points: hv, clean: false };
}

/** Points-only convenience wrapper over {@link routeSchematicWireDetailed}. */
export function routeSchematicWire(input: {
  source: Point;
  target: Point;
  obstacles: Rect[];
}): Point[] {
  return routeSchematicWireDetailed(input).points;
}
