/**
 * Obstacle collection and route planning for the schematic auto-router.
 *
 * Two kinds of thing are in the way of a wire, and they are not equal:
 *  - CONNECTION HAZARDS (`connection-hazards.ts`): pins, ports, junctions, wire
 *    ends and labels. Touching one of another net shorts the nets, so no route
 *    may ever do it — not even as a fallback.
 *  - COSMETIC obstacles: component bodies, port symbols, existing wires.
 *    Crossing one is ugly or hard to read but electrically harmless.
 *
 * `routeWireAvoidingNets` gives up cosmetic obstacles step by step and never
 * gives up a hazard. The parts that own the endpoints are obstacles as well:
 * their body is a wall whose edge passes through the pin tips, so a wire leaves
 * a pin outwards and cannot run over the part's other pins.
 *
 * Everything is culled to a corridor around the source→target bbox so far-away
 * geometry can't bloat the lattice, and the route may not leave that corridor.
 * Deterministic: pure integer-nm, and the
 * output Rect order does not affect the router (its A* tie-break is
 * order-independent). Obstacle edges are pushed out to the schematic grid, so
 * a detour between on-grid pins stays on-grid.
 */
import type {
  DesignerPin,
  DesignerPrimitive,
  DesignerSchematicProjection,
} from "../../sdks/designer/types";
import { SCHEMATIC_GRID_NM } from "../domain/editor-grid";
import {
  chebyshevDistance,
  collectConnectionHazards,
  pathJoinsForeignNet,
  type ConnectionHazard,
} from "./connection-hazards";
import {
  inflateRect,
  routeSchematicWireDetailed,
  type OverlapWall,
  type Rect,
  type SchematicRouteResult,
} from "./schematic-autoroute";
import type { Point } from "./manhattan";

/** Inflation around each part's pin bounding box. */
export const WIRE_OBSTACLE_MARGIN_NM = SCHEMATIC_GRID_NM;
/** Margin around the source→target bbox within which geometry counts. */
export const WIRE_OBSTACLE_CORRIDOR_NM = 25_000_000;
/** Inflation around each existing wire segment — one grid step, so parallel
 *  wires pack one grid apart and stay on the grid. */
export const WIRE_WIRE_MARGIN_NM = SCHEMATIC_GRID_NM;
/** Inflation around each power/ground/portal primitive body. */
export const PRIMITIVE_OBSTACLE_MARGIN_NM = SCHEMATIC_GRID_NM;

/** Usual distance between two pins of a schematic symbol, 2.54 mm. */
const PIN_PITCH_NM = 2 * SCHEMATIC_GRID_NM;

const PRIMITIVE_PIN_PREFIX = "primitive:";

/** Primitive body bounds (nm) — mirrors the frontend PRIMITIVE_LOCAL_BOUNDS_MM.
 *  Connection point is the local origin (0,0). */
const PRIMITIVE_BOUNDS_NM: Record<
  DesignerPrimitive["kind"],
  { minX: number; minY: number; maxX: number; maxY: number }
> = {
  gnd: { minX: -2_032_000, minY: -3_556_000, maxX: 2_032_000, maxY: 0 },
  pwr: { minX: -1_270_000, minY: 0, maxX: 1_270_000, maxY: 2_794_000 },
  net_portal: { minX: -4_470_000, minY: -1_016_000, maxX: 0, maxY: 1_016_000 },
  // Junction nodes sit ON wires by definition — zero body; also skipped
  // entirely in collectWireObstacles (never a routing wall).
  junction: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
};

function pinOwnerPartId(pinId: string): string | null {
  if (pinId.startsWith(PRIMITIVE_PIN_PREFIX)) return null;
  const idx = pinId.indexOf(":");
  return idx > 0 ? pinId.slice(0, idx) : null;
}

function primitiveIdFromPinId(pinId: string): string | null {
  return pinId.startsWith(PRIMITIVE_PIN_PREFIX)
    ? pinId.slice(PRIMITIVE_PIN_PREFIX.length)
    : null;
}

type Part = DesignerSchematicProjection["parts"][number];

/** The pins of each separately drawn unit of a part. A wire may run between two
 *  units. Pins shared by all units are drawn with the first one. */
export function unitPins(part: Part): Part["pins"][] {
  const units = [
    ...new Set(part.pins.map((pin) => pin.unit).filter((unit) => unit > 0)),
  ];
  if (units.length < 2) return part.pins.length > 0 ? [part.pins] : [];
  const first = Math.min(...units);
  return units.map((unit) =>
    part.pins.filter((pin) => Math.max(pin.unit, first) === unit),
  );
}

/** Box through a unit's pin tips. */
function pinTipRect(pins: Part["pins"]): Rect {
  const xs = pins.map((pin) => pin.worldPositionNm.x);
  const ys = pins.map((pin) => pin.worldPositionNm.y);
  return {
    minX: Math.min(...xs),
    minY: Math.min(...ys),
    maxX: Math.max(...xs),
    maxY: Math.max(...ys),
  };
}

/**
 * The tip box, made longer where the pins stand in two facing rows: there the
 * body reaches past the outer pins, usually by a pin pitch, and a wire from one
 * corner pin to the opposite one would cross it.
 */
function facingRowsRect(pins: Part["pins"]): Rect {
  const rect = pinTipRect(pins);
  const width = rect.maxX - rect.minX;
  const height = rect.maxY - rect.minY;
  if (width === 0 || height === 0) return rect;
  const tips = pins.map((pin) => pin.worldPositionNm);
  const leftRight = tips.every(({ x }) => x === rect.minX || x === rect.maxX);
  const topBottom = tips.every(({ y }) => y === rect.minY || y === rect.maxY);
  // With only the four corners taken, the leads run along the longer side.
  if (leftRight && (!topBottom || width >= height)) {
    rect.minY -= PIN_PITCH_NM;
    rect.maxY += PIN_PITCH_NM;
  } else if (topBottom) {
    rect.minX -= PIN_PITCH_NM;
    rect.maxX += PIN_PITCH_NM;
  }
  return rect;
}

/** Boxes that stand for a unit's body, the roomiest first. */
function unitBodyRects(pins: Part["pins"], roomy: boolean): Rect[] {
  const body = facingRowsRect(pins);
  const rects = roomy ? [inflateRect(body, WIRE_OBSTACLE_MARGIN_NM)] : [];
  if (pins.length < 2) return rects;
  // One grid step wide each side where all pins are in line (a resistor's body
  // has a width).
  if (body.minX === body.maxX) {
    body.minX -= SCHEMATIC_GRID_NM;
    body.maxX += SCHEMATIC_GRID_NM;
  }
  if (body.minY === body.maxY) {
    body.minY -= SCHEMATIC_GRID_NM;
    body.maxY += SCHEMATIC_GRID_NM;
  }
  // The tip box is what is left when another part's pin is right next to it.
  return [...rects, body, pinTipRect(pins)];
}

function rotatePointNm(x: number, y: number, deg: number): Point {
  const r = ((deg % 360) + 360) % 360;
  if (r === 90) return { x: -y, y: x };
  if (r === 180) return { x: -x, y: -y };
  if (r === 270) return { x: y, y: -x };
  return { x, y };
}

/** Rotated, translated body box of a primitive. Its connection point lies on
 *  the box edge. */
function primitiveBodyRect(prim: DesignerPrimitive): Rect {
  const b = PRIMITIVE_BOUNDS_NM[prim.kind];
  const corners = [
    rotatePointNm(b.minX, b.minY, prim.rotationDeg),
    rotatePointNm(b.maxX, b.minY, prim.rotationDeg),
    rotatePointNm(b.minX, b.maxY, prim.rotationDeg),
    rotatePointNm(b.maxX, b.maxY, prim.rotationDeg),
  ];
  return {
    minX: Math.min(...corners.map((c) => c.x)) + prim.positionNm.x,
    minY: Math.min(...corners.map((c) => c.y)) + prim.positionNm.y,
    maxX: Math.max(...corners.map((c) => c.x)) + prim.positionNm.x,
    maxY: Math.max(...corners.map((c) => c.y)) + prim.positionNm.y,
  };
}

function intersectsCorridor(rect: Rect, corridor: Rect): boolean {
  return !(
    rect.maxX < corridor.minX ||
    rect.minX > corridor.maxX ||
    rect.maxY < corridor.minY ||
    rect.minY > corridor.maxY
  );
}

function strictlyContains(rect: Rect, point: Point): boolean {
  return (
    rect.minX < point.x &&
    point.x < rect.maxX &&
    rect.minY < point.y &&
    point.y < rect.maxY
  );
}

/** Push every edge out to the schematic grid, so detours along it stay on it. */
function snapRectOutward(rect: Rect): Rect {
  const down = (v: number) =>
    Math.floor(v / SCHEMATIC_GRID_NM) * SCHEMATIC_GRID_NM;
  const up = (v: number) =>
    Math.ceil(v / SCHEMATIC_GRID_NM) * SCHEMATIC_GRID_NM;
  return {
    minX: down(rect.minX),
    minY: down(rect.minY),
    maxX: up(rect.maxX),
    maxY: up(rect.maxY),
  };
}

/** The first (roomiest) candidate that leaves both endpoints able to escape. */
function firstEscapable(
  candidates: readonly Rect[],
  source: Point,
  target: Point,
): Rect | null {
  for (const candidate of candidates) {
    for (const rect of [snapRectOutward(candidate), candidate]) {
      if (!strictlyContains(rect, source) && !strictlyContains(rect, target))
        return rect;
    }
  }
  return null;
}

interface WireRouteOptions {
  source: Point;
  target: Point;
  sourcePinId: string;
  targetPinId: string;
  /** Set when `target` is a tap on this wire rather than a pin. */
  targetWireId?: string;
  wires?: DesignerSchematicProjection["wires"];
}

function corridorFor(source: Point, target: Point): Rect {
  return inflateRect(
    {
      minX: Math.min(source.x, target.x),
      minY: Math.min(source.y, target.y),
      maxX: Math.max(source.x, target.x),
      maxY: Math.max(source.y, target.y),
    },
    WIRE_OBSTACLE_CORRIDOR_NM,
  );
}

/** Component bodies and port symbols. `clearance` keeps wires one step off
 *  bodies the route has no business with; endpoint owners are always tight. */
function bodyObstacles(
  projection: DesignerSchematicProjection,
  opts: WireRouteOptions,
  clearance: boolean,
): Rect[] {
  const { source, target, sourcePinId, targetPinId } = opts;
  const corridor = corridorFor(source, target);
  const ownerParts = new Set([
    pinOwnerPartId(sourcePinId),
    pinOwnerPartId(targetPinId),
  ]);
  const ownerPrimitives = new Set([
    primitiveIdFromPinId(sourcePinId),
    primitiveIdFromPinId(targetPinId),
  ]);
  const obstacles: Rect[] = [];
  const add = (candidates: Array<Rect | null>) => {
    const rect = firstEscapable(
      candidates.filter((r): r is Rect => r !== null),
      source,
      target,
    );
    if (rect && intersectsCorridor(rect, corridor)) obstacles.push(rect);
  };
  for (const part of projection.parts) {
    const roomy = clearance && !ownerParts.has(part.id);
    for (const pins of unitPins(part)) {
      add(unitBodyRects(pins, roomy));
    }
  }
  for (const prim of projection.primitives) {
    if (prim.kind === "junction") continue;
    const body = primitiveBodyRect(prim);
    const roomy = clearance && !ownerPrimitives.has(prim.id);
    add([roomy ? inflateRect(body, PRIMITIVE_OBSTACLE_MARGIN_NM) : null, body]);
  }
  return obstacles;
}

type WireSegment = OverlapWall & { wireId: string };

/**
 * Segments of existing wires that a new route must keep off. A wire sharing
 * BOTH endpoint pins is the wire being re-routed itself and never counts. Of a
 * wire sharing ONE endpoint pin (same net) the segment at the shared end — and
 * any that `reaches` the shared point — is free, so the route can leave the pin
 * but never rides the rest of that wire.
 */
function blockingWireSegments(
  projection: DesignerSchematicProjection,
  opts: WireRouteOptions,
  reaches: (segment: OverlapWall, sharedPoint: Point) => boolean,
): WireSegment[] {
  const endpointPinIds = new Set([opts.sourcePinId, opts.targetPinId]);
  const segments: WireSegment[] = [];
  for (const wire of opts.wires ?? projection.wires) {
    const sharesSource = endpointPinIds.has(wire.sourcePinId);
    const sharesTarget = endpointPinIds.has(wire.targetPinId);
    if (sharesSource && sharesTarget) continue;
    const pts = wire.pointsNm;
    const sharedPoints: Point[] = [];
    if (sharesSource && pts[0]) sharedPoints.push(pts[0]);
    if (sharesTarget && pts.length > 0) sharedPoints.push(pts.at(-1)!);
    const lastSegment = pts.length - 1;
    for (let index = 1; index < pts.length; index += 1) {
      if (sharesSource && index === 1) continue;
      if (sharesTarget && index === lastSegment) continue;
      const segment = {
        wireId: wire.id,
        a: pts[index - 1]!,
        b: pts[index]!,
      };
      if (sharedPoints.some((point) => reaches(segment, point))) continue;
      segments.push(segment);
    }
  }
  return segments;
}

function wireSegmentRect({ a, b }: OverlapWall): Rect {
  return inflateRect(
    {
      minX: Math.min(a.x, b.x),
      minY: Math.min(a.y, b.y),
      maxX: Math.max(a.x, b.x),
      maxY: Math.max(a.y, b.y),
    },
    WIRE_WIRE_MARGIN_NM,
  );
}

/**
 * Square keepout around a connection hazard: a route may pass along its edge,
 * half a pin pitch away, never through it. Shrunk where an endpoint is closer
 * than that. Null when an endpoint already touches the hazard — that contact is
 * where the user put the pin, not something a route can avoid.
 */
function hazardKeepout(
  hazard: ConnectionHazard,
  source: Point,
  target: Point,
  sizeNm: number,
): Rect | null {
  const half = Math.min(
    sizeNm,
    chebyshevDistance(hazard.point, source),
    chebyshevDistance(hazard.point, target),
  );
  if (half <= hazard.reachNm) return null;
  const { x, y } = hazard.point;
  return inflateRect({ minX: x, minY: y, maxX: x, maxY: y }, half);
}

function hazardKeepouts(
  hazards: readonly ConnectionHazard[],
  opts: WireRouteOptions,
  sizeNm: number,
): Rect[] {
  const corridor = corridorFor(opts.source, opts.target);
  const rects: Rect[] = [];
  for (const hazard of hazards) {
    const rect = hazardKeepout(hazard, opts.source, opts.target, sizeNm);
    if (rect && intersectsCorridor(rect, corridor)) rects.push(rect);
  }
  return rects;
}

/** Drop keepouts another obstacle already covers — they only grow the lattice. */
function withoutCovered(keepouts: Rect[], obstacles: readonly Rect[]): Rect[] {
  return keepouts.filter(
    (keepout) =>
      !obstacles.some(
        (rect) =>
          rect.minX <= keepout.minX &&
          rect.minY <= keepout.minY &&
          rect.maxX >= keepout.maxX &&
          rect.maxY >= keepout.maxY,
      ),
  );
}

/**
 * Every obstacle rect a first-choice source→target route keeps clear of:
 * bodies, other wires, and every connection hazard. `wires` defaults to the
 * projection's wires but can be overridden (e.g. by the arrange pass, which
 * re-routes against in-progress geometry).
 */
export function collectWireObstacles(
  projection: DesignerSchematicProjection,
  opts: WireRouteOptions,
): Rect[] {
  const { source, target } = opts;
  const corridor = corridorFor(source, target);
  const obstacles = bodyObstacles(projection, opts, true);
  const segments = blockingWireSegments(projection, opts, (segment, point) => {
    const rect = wireSegmentRect(segment);
    return (
      rect.minX <= point.x &&
      point.x <= rect.maxX &&
      rect.minY <= point.y &&
      point.y <= rect.maxY
    );
  });
  for (const segment of segments) {
    if (segment.wireId === opts.targetWireId) continue;
    const rect = wireSegmentRect(segment);
    if (intersectsCorridor(rect, corridor)) obstacles.push(rect);
  }
  const hazards = collectConnectionHazards(projection, opts);
  const keepouts = hazardKeepouts(hazards, opts, SCHEMATIC_GRID_NM);
  return [...obstacles, ...withoutCovered(keepouts, obstacles)];
}

/**
 * Route source→target without ever joining a third net.
 *
 *  1. Clear of bodies, wires and every connection point.
 *  2. Crossing other wires at right angles (ordinary schematic practice), still
 *     clear of bodies and never running along a wire.
 *  3. Clear of other nets' connection points only — `clean: false`.
 *  4. Nothing works: the plain L-bend with `clean: false`, and
 *     `joinsForeignNet: true` when it would short nets. Never commit that one.
 */
export function routeWireAvoidingNets(
  projection: DesignerSchematicProjection,
  opts: WireRouteOptions,
): SchematicRouteResult {
  const { source, target } = opts;
  const corridor = corridorFor(source, target);
  const overlapWalls = blockingWireSegments(
    projection,
    opts,
    () => false,
  ).filter((segment) => intersectsCorridor(wireSegmentRect(segment), corridor));
  const first = routeSchematicWireDetailed({
    source,
    target,
    obstacles: collectWireObstacles(projection, opts),
    // A tapped wire has to be reached, so it is no wall, but not ridden.
    overlapWalls: overlapWalls.filter(
      ({ wireId }) => wireId === opts.targetWireId,
    ),
    wallPitchNm: SCHEMATIC_GRID_NM,
    bounds: corridor,
  });
  if (first.clean) return first;

  const foreign = collectConnectionHazards(projection, opts).filter(
    (hazard) => hazard.foreign,
  );
  const bodies = bodyObstacles(projection, opts, false);
  const crossing = routeSchematicWireDetailed({
    source,
    target,
    obstacles: [
      ...bodies,
      ...withoutCovered(
        hazardKeepouts(foreign, opts, SCHEMATIC_GRID_NM),
        bodies,
      ),
    ],
    overlapWalls,
    wallPitchNm: SCHEMATIC_GRID_NM,
    bounds: corridor,
  });
  if (crossing.clean) return crossing;

  const lastResort = routeSchematicWireDetailed({
    source,
    target,
    obstacles: hazardKeepouts(foreign, opts, SCHEMATIC_GRID_NM / 2),
    bounds: corridor,
  });
  return {
    points: lastResort.points,
    clean: false,
    joinsForeignNet: pathJoinsForeignNet(lastResort.points, foreign),
  };
}

/**
 * Auto-route a pin→pin wire. Pass an explicit `wires` set to route against
 * in-progress geometry (arrange pass). See `routeWireAvoidingNets` for what
 * `clean` and `joinsForeignNet` mean.
 */
export function autoRouteWirePointsDetailed(
  projection: DesignerSchematicProjection,
  sourcePin: DesignerPin,
  targetPin: DesignerPin,
  wires?: DesignerSchematicProjection["wires"],
): SchematicRouteResult {
  return routeWireAvoidingNets(projection, {
    source: sourcePin.worldPositionNm,
    target: targetPin.worldPositionNm,
    sourcePinId: sourcePin.id,
    targetPinId: targetPin.id,
    wires,
  });
}

/** Points-only convenience wrapper over {@link autoRouteWirePointsDetailed}. */
export function autoRouteWirePoints(
  projection: DesignerSchematicProjection,
  sourcePin: DesignerPin,
  targetPin: DesignerPin,
  wires?: DesignerSchematicProjection["wires"],
): Point[] {
  return autoRouteWirePointsDetailed(projection, sourcePin, targetPin, wires)
    .points;
}
