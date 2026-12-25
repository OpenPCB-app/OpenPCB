import { widthOn } from "./rules";
import { directionOf, turnBetween } from "./grid";
import {
  ALL_EXITS,
  anchorEnd,
  bends,
  exitsAwayFrom,
  nodePoint,
} from "./net-terminals";
import type { PadNeck } from "./pad-necks";
import type { RouteLink, Router, RouteSegment, RouteTask } from "./router";
import { NM, segmentSegmentSq } from "./shape";

export interface NmPoint {
  x: number;
  y: number;
}

/** Track on one layer, in drawing order. */
export interface TrackRun {
  layer: number;
  points: NmPoint[];
}

/** A narrower piece at a pad, from the pad's centre outwards. */
export interface NeckRun extends TrackRun {
  neck: PadNeck;
}

/** One end of the first or last run. */
interface ShapeEnd {
  neck: NeckRun | null;
  /** Directions the run may leave in. */
  exits: number;
}

/** The final copper of one task: off the grid at its ends, corners pulled in. */
export interface RouteShape {
  task: RouteTask;
  runs: TrackRun[];
  start: ShapeEnd;
  end: ShapeEnd;
  vias: NmPoint[];
}

/** A pad centre is looked for from this many of the first grid nodes. */
const LEAD_NODES = 12;
/** A corner is worth this much track, so a shorter staircase never wins. */
const CORNER_NM = 0.3 * NM;

interface Bend {
  router: Router;
  shapes: readonly (RouteShape | null)[];
  task: RouteTask;
  layer: number;
}

export const necksIn = ({ start, end }: RouteShape): NeckRun[] =>
  [start.neck, end.neck].filter((n): n is NeckRun => n !== null);

export function segmentsOf(shape: RouteShape): RouteSegment[] {
  const pieces = (run: TrackRun, widthMm?: number): RouteSegment[] =>
    run.points.slice(1).map((p, i) => ({
      layer: run.layer,
      ax: run.points[i]!.x,
      ay: run.points[i]!.y,
      bx: p.x,
      by: p.y,
      widthMm,
    }));
  return [
    ...shape.runs.flatMap((run) => pieces(run)),
    ...necksIn(shape).flatMap((run) => pieces(run, run.neck.widthMm)),
  ];
}

/** Every route of the router as final copper, in task order. */
export function shapeRoutes(router: Router): Array<RouteShape | null> {
  const shapes: Array<RouteShape | null> = router.tasks.map((task) =>
    task.route && task.route.nodes.length > 0 ? rawShape(router, task) : null,
  );
  for (const task of router.tasks) {
    const shape = shapes[task.index];
    if (shape) attachEnds(router, shapes, shape);
  }
  for (const task of router.tasks) {
    const shape = shapes[task.index];
    if (shape) pullCorners(router, shapes, shape);
  }
  return shapes;
}

function rawShape(router: Router, task: RouteTask): RouteShape {
  const { grid } = router;
  const { nodes } = task.route!;
  const runs: TrackRun[] = [];
  const vias: NmPoint[] = [];
  let run: TrackRun | null = null;
  for (const node of nodes) {
    const layer = Math.floor(node / grid.cells);
    const p = nodePoint(grid, node);
    if (!run || run.layer !== layer) {
      if (run) vias.push(p);
      run = { layer, points: [] };
      runs.push(run);
    }
    run.points.push(p);
  }
  const endOf = ({ neck, exits }: RouteLink): ShapeEnd => ({
    neck: neck && { neck, layer: neck.layer, points: [...neck.points] },
    exits,
  });
  const { start, end } = task.route!;
  return { task, runs, start: endOf(start), end: endOf(end), vias };
}

/** Joins both ends to the copper they stand on, then drops needless points. */
function attachEnds(
  router: Router,
  shapes: readonly (RouteShape | null)[],
  shape: RouteShape,
): void {
  const { task, runs } = shape;
  const { route } = task;
  const first = runs[0]!;
  const pins = pinnedPoints(router, shape);
  const bend = { router, shapes, task, layer: first.layer };
  attachStart(bend, first, route!.start, pins);
  shortenNeck(bend, first, shape.start);
  const last = runs[runs.length - 1]!;
  bend.layer = last.layer;
  last.points.reverse();
  attachStart(bend, last, route!.end, pins);
  shortenNeck(bend, last, shape.end);
  last.points.reverse();
  for (const run of runs) run.points = withoutMidpoints(run.points);
  shape.runs = runs.filter((run) => run.points.length > 1);
}

function attachStart(
  bend: Bend,
  run: TrackRun,
  link: RouteLink,
  pins: readonly NmPoint[],
): void {
  if (link.anchor < 0) return;
  const { points } = run;
  const anchor = bend.task.net.terminals.anchorList[link.anchor]!;
  if (anchor.kind === "line") {
    if (points.length < 2) return;
    const d = directionOf(
      points[0]!.x - points[1]!.x,
      points[0]!.y - points[1]!.y,
    );
    const end = anchorEnd(anchor, points[0]!, d);
    // The end already touches the track; the centreline is only nicer.
    if (end && isClear(bend, [end, points[0]!], true)) points.unshift(end);
    return;
  }
  if (points.length < 2) return;
  let best: NmPoint[] | null = null;
  let bestCost = Infinity;
  const limit = Math.min(points.length - 1, LEAD_NODES);
  let walked = 0;
  for (let i = 0; i <= limit; i += 1) {
    if (i > 0)
      walked += Math.hypot(
        points[i]!.x - points[i - 1]!.x,
        points[i]!.y - points[i - 1]!.y,
      );
    // A branch keeps the straight piece on both sides of where it leaves.
    if (i > 0 && holdsPin(points, 0, i, pins)) break;
    const at = points[i]!;
    if (at.x === anchor.x && at.y === anchor.y) {
      best = points.slice(i);
      break;
    }
    for (const middle of bends(anchor, at)) {
      const lead = [anchor, ...middle, at].map((p) => ({ x: p.x, y: p.y }));
      const next = points[i + 1];
      if (next && !turnsAllowed([...lead, next])) continue;
      const cost =
        pathLength(lead) -
        walked +
        CORNER_NM * cornersOf(next ? [...lead, next] : lead);
      if (cost >= bestCost || !isClear(bend, lead, true)) continue;
      // From beside the pad the lead is what joins it, not only nicer.
      if (!anchor.isApart && showsMore(bend, lead, points.slice(0, i + 1))) {
        continue;
      }
      bestCost = cost;
      best = [...lead, ...points.slice(i + 1)];
    }
  }
  if (best) run.points = best;
}

/** A neck ends, to a µm, where the full width fits; from there the run starts. */
const NECK_STEP_NM = 1000;

/**
 * Hands the outer part of a neck over to the run, as much as is clear. A run
 * that starts out of the mask openings of other pads stays out of them.
 */
function shortenNeck(bend: Bend, run: TrackRun, end: ShapeEnd): void {
  if (!end.neck) return;
  const { neck } = end.neck;
  const inner = [...end.neck.points];
  let outer = [inner.pop()!];
  const { netId, profile } = bend.task.net;
  const isOffMasks = (points: readonly NmPoint[]): boolean =>
    bend.router.pathIsClear(profile, netId, bend.layer, points, true);
  const startsOff = isOffMasks([outer[0]!, outer[0]!]);
  const fits = (points: readonly NmPoint[]): boolean =>
    isClear(bend, points, true) && (!startsOff || isOffMasks(points));
  while (inner.length > 0) {
    const from = outer[0]!;
    const to = inner[inner.length - 1]!;
    if (fits([to, ...outer])) {
      outer = [inner.pop()!, ...outer];
      continue;
    }
    // Clear up to `near` steps from `from`, not up to `far`.
    const length = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y));
    const along = (steps: number): NmPoint => ({
      x: from.x + Math.sign(to.x - from.x) * steps * NECK_STEP_NM,
      y: from.y + Math.sign(to.y - from.y) * steps * NECK_STEP_NM,
    });
    let near = 0;
    let far = Math.ceil(length / NECK_STEP_NM);
    while (far - near > 1) {
      const middle = (near + far) >> 1;
      if (fits([along(middle), ...outer])) near = middle;
      else far = middle;
    }
    if (near > 0) outer = [along(near), ...outer];
    break;
  }
  run.points = [...outer, ...run.points.slice(1)];
  const joint = outer[0]!;
  const back = inner[inner.length - 1];
  end.neck = back
    ? { neck, layer: run.layer, points: [...inner, joint] }
    : null;
  end.exits = back
    ? exitsAwayFrom([directionOf(back.x - joint.x, back.y - joint.y)])
    : ALL_EXITS;
}

function withoutMidpoints(points: readonly NmPoint[]): NmPoint[] {
  const out: NmPoint[] = [];
  for (const p of points) {
    const b = out[out.length - 1];
    if (b && b.x === p.x && b.y === p.y) continue;
    const a = out[out.length - 2];
    if (
      a &&
      b &&
      directionOf(b.x - a.x, b.y - a.y) >= 0 &&
      directionOf(b.x - a.x, b.y - a.y) === directionOf(p.x - b.x, p.y - b.y)
    ) {
      out.pop();
    }
    out.push(p);
  }
  return out;
}

function pathLength(points: readonly NmPoint[]): number {
  let sum = 0;
  for (let i = 1; i < points.length; i += 1) {
    sum += Math.hypot(
      points[i]!.x - points[i - 1]!.x,
      points[i]!.y - points[i - 1]!.y,
    );
  }
  return sum;
}

function directions(points: readonly NmPoint[]): number[] {
  return points
    .slice(1)
    .map((p, i) => directionOf(p.x - points[i]!.x, p.y - points[i]!.y));
}

/** 45° counts one, 90° two. */
function cornersOf(points: readonly NmPoint[]): number {
  const dirs = directions(points);
  let sum = 0;
  for (let i = 1; i < dirs.length; i += 1)
    sum += turnBetween(dirs[i - 1]!, dirs[i]!);
  return sum;
}

/** Every leg octilinear and no corner sharper than 90°. */
function turnsAllowed(points: readonly NmPoint[]): boolean {
  const dirs = directions(points);
  return dirs.every(
    (d, i) => d >= 0 && (i === 0 || turnBetween(dirs[i - 1]!, d) <= 2),
  );
}

/**
 * Legal against everything fixed, the other new routes, and no second copper on
 * top of the net's own. `atEnd` = the piece starts or ends on own copper.
 */
function isClear(
  bend: Bend,
  points: readonly NmPoint[],
  atEnd: boolean,
): boolean {
  const { router, shapes, task, layer } = bend;
  const { netId, profile } = task.net;
  if (!router.pathIsClear(profile, netId, layer, points)) return false;
  const segments = points.slice(1).map((p, i) => ({
    layer,
    ax: points[i]!.x,
    ay: points[i]!.y,
    bx: p.x,
    by: p.y,
  }));
  const mine = { netId, profile, segments, vias: [] };
  for (const other of shapes) {
    if (!other || other.task === task) continue;
    const theirs = segmentsOf(other);
    if (other.task.net !== task.net) {
      const copper = {
        netId: other.task.net.netId,
        profile: other.task.net.profile,
        segments: theirs,
        vias: other.vias,
      };
      if (router.conflictPoint(mine, copper)) return false;
    } else if (crowdsOwn(segments, theirs, widthOn(profile, router.grid.layers[layer]!) * NM, atEnd)) {
      return false;
    }
  }
  return !crowdsOwn(
    segments,
    router.boardTracks(task.net),
    widthOn(profile, router.grid.layers[layer]!) * NM,
    atEnd,
  );
}

/** The new piece would show in mask openings over more than a step longer. */
function showsMore(
  { router, task, layer }: Bend,
  piece: readonly NmPoint[],
  old: readonly NmPoint[],
): boolean {
  const { profile, netId } = task.net;
  const shown = router.shownInMask(profile, netId, layer, piece);
  return (
    shown > 1 && shown > router.shownInMask(profile, netId, layer, old) + 1
  );
}

function crowdsOwn(
  mine: readonly RouteSegment[],
  own: readonly RouteSegment[],
  widthNm: number,
  atEnd: boolean,
): boolean {
  for (const s of mine) {
    for (const t of own) {
      if (s.layer !== t.layer) continue;
      if (!atEnd) {
        const gap = segmentSegmentSq(
          s.ax,
          s.ay,
          s.bx,
          s.by,
          t.ax,
          t.ay,
          t.bx,
          t.by,
        );
        if (gap < widthNm * widthNm) return true;
      } else if (overlaps(s, t)) return true;
    }
  }
  return false;
}

/** Two segments that share more than a point of one line. */
function overlaps(s: RouteSegment, t: RouteSegment): boolean {
  const dx = s.bx - s.ax;
  const dy = s.by - s.ay;
  const length = Math.hypot(dx, dy);
  if (length === 0) return false;
  const off = (x: number, y: number): number =>
    Math.abs((x - s.ax) * dy - (y - s.ay) * dx) / length;
  if (off(t.ax, t.ay) > 1 || off(t.bx, t.by) > 1) return false;
  const along = (x: number, y: number): number =>
    ((x - s.ax) * dx + (y - s.ay) * dy) / length;
  const lo = Math.min(along(t.ax, t.ay), along(t.bx, t.by));
  const hi = Math.max(along(t.ax, t.ay), along(t.bx, t.by));
  return Math.min(hi, length) - Math.max(lo, 0) > 1;
}

/** Replaces pieces of a run by one or two legs where that is shorter or straighter. */
function pullCorners(
  router: Router,
  shapes: readonly (RouteShape | null)[],
  shape: RouteShape,
): void {
  const { task, start, end } = shape;
  const pinned = pinnedPoints(router, shape);
  shape.runs.forEach((run) => {
    const bend = { router, shapes, task, layer: run.layer };
    const isFirst = run === shape.runs[0];
    const isLast = run === shape.runs[shape.runs.length - 1];
    for (let changed = true; changed; ) {
      changed = false;
      const { points } = run;
      search: for (let i = 0; i < points.length - 2; i += 1) {
        for (let j = points.length - 1; j >= i + 2; j -= 1) {
          if (holdsPin(points, i, j, pinned)) continue;
          const old = [
            ...points.slice(Math.max(0, i - 1), i),
            ...points.slice(i, j + 1),
            ...points.slice(j + 1, j + 2),
          ];
          const oldCost = pathLength(old) + CORNER_NM * cornersOf(old);
          for (const middle of bends(points[i]!, points[j]!)) {
            const hop = [points[i]!, ...middle, points[j]!];
            const context = [
              ...points.slice(Math.max(0, i - 1), i),
              ...hop,
              ...points.slice(j + 1, j + 2),
            ];
            if (!turnsAllowed(context)) continue;
            const cost = pathLength(context) + CORNER_NM * cornersOf(context);
            if (cost > oldCost - 1) continue;
            const dirs = directions(hop);
            if (isFirst && i === 0 && !(start.exits & (1 << dirs[0]!)))
              continue;
            if (
              isLast &&
              j === points.length - 1 &&
              !(end.exits & (1 << (dirs[dirs.length - 1]! ^ 4)))
            ) {
              continue;
            }
            const atEnd = i === 0 || j === points.length - 1;
            if (!isClear(bend, hop, atEnd)) continue;
            if (showsMore(bend, hop, points.slice(i, j + 1))) continue;
            run.points = withoutMidpoints([
              ...points.slice(0, i),
              ...hop,
              ...points.slice(j + 1),
            ]);
            changed = true;
            break search;
          }
        }
      }
    }
  });
}

/** Where other routes branch off, and the waypoints: these stay on the line. */
function pinnedPoints(router: Router, shape: RouteShape): NmPoint[] {
  const { task } = shape;
  const pins = task.waypoints.map((w) => nodePoint(router.grid, w.cell));
  for (const other of task.net.tasks) {
    const { route } = other;
    if (!route || route.nodes.length === 0) continue;
    if (route.start.task === task.index) {
      pins.push(nodePoint(router.grid, route.nodes[0]!));
    }
    if (route.end.task === task.index) {
      pins.push(nodePoint(router.grid, route.nodes[route.nodes.length - 1]!));
    }
  }
  return pins;
}

function holdsPin(
  points: readonly NmPoint[],
  i: number,
  j: number,
  pins: readonly NmPoint[],
): boolean {
  return pins.some((p) => {
    for (let k = i; k < j; k += 1) {
      const a = points[k]!;
      const b = points[k + 1]!;
      if (segmentSegmentSq(p.x, p.y, p.x, p.y, a.x, a.y, b.x, b.y) < 1) {
        return true;
      }
    }
    return false;
  });
}
