interface Point { x: number; y: number }

/** A bend this close (nm) to the axis of its neighbour was meant to be on it. */
const ALIGN_NM = 100_000;

const isRoutable = (a: Point, b: Point) => a.x === b.x || a.y === b.y || Math.abs(b.x - a.x) === Math.abs(b.y - a.y);

/** Turn between two directions in steps of 45°, 0 to 4. */
function turn(a: Point | null, b: Point | null): number {
  if (!a || !b) return 0;
  const angle = Math.abs(Math.atan2(a.x * b.y - a.y * b.x, a.x * b.x + a.y * b.y));
  return Math.round(angle / (Math.PI / 4));
}

const direction = (a: Point, b: Point): Point => ({ x: Math.sign(b.x - a.x), y: Math.sign(b.y - a.y) });

/** Moves inner bends onto the axis of their neighbour, going from one end to the other. */
function alignFrom(points: Point[]): void {
  for (let index = 1; index < points.length - 1; index += 1) {
    for (const axis of ["x", "y"] as const) {
      const wanted = points[index - 1]![axis];
      const given = points[index]![axis];
      if (given === wanted || Math.abs(given - wanted) > ALIGN_NM) continue;
      for (let next = index; next < points.length - 1 && points[next]![axis] === given; next += 1) points[next]![axis] = wanted;
    }
  }
}

/**
 * Makes every segment run at a multiple of 45°. The first and last point never move. Bends nearly in
 * line with their neighbour are put in line; any other odd segment becomes a straight and a diagonal
 * piece, in the order that turns least.
 */
export function fitTo45(given: readonly Point[]): Point[] {
  const points = given.map((point) => ({ ...point }));
  if (points.every((point, index) => index === 0 || isRoutable(points[index - 1]!, point))) return points;
  alignFrom(points);
  points.reverse();
  alignFrom(points);
  points.reverse();
  const path: Point[] = [points[0]!];
  for (let index = 1; index < points.length; index += 1) {
    const from = path.at(-1)!;
    const to = points[index]!;
    if (!isRoutable(from, to)) {
      const before = path.length > 1 ? direction(path.at(-2)!, from) : null;
      const following = points[index + 1];
      const after = following && isRoutable(to, following) ? direction(to, following) : null;
      const step = Math.min(Math.abs(to.x - from.x), Math.abs(to.y - from.y));
      const { x, y } = direction(from, to);
      const elbows = [{ x: to.x - x * step, y: to.y - y * step }, { x: from.x + x * step, y: from.y + y * step }];
      const sharpest = (elbow: Point) => Math.max(turn(before, direction(from, elbow)), turn(direction(elbow, to), after));
      path.push(sharpest(elbows[1]!) < sharpest(elbows[0]!) ? elbows[1]! : elbows[0]!);
    }
    path.push(to);
  }
  return path.filter((point, index) => index === 0 || point.x !== path[index - 1]!.x || point.y !== path[index - 1]!.y);
}
