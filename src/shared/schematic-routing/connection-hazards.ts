/**
 * Connection hazards for the schematic auto-router.
 *
 * A schematic wire connects to everything its path touches: part pins, power /
 * ground / portal / junction points, the ends of other wires, and net labels
 * within their attach tolerance (see `deriveNetComponents`). For the router
 * those points are not cosmetic obstacles — running over one of another net
 * silently shorts the two nets. This module lists them, says which net each is
 * on, and gives the exact predicate "does this path touch that point".
 */
import {
  SCHEMATIC_LABEL_ATTACH_TOLERANCE_NM,
  type DesignerSchematicProjection,
} from "../../sdks/designer/types";
import type { Point } from "./manhattan";

export interface ConnectionHazard {
  point: Point;
  /** A path closer than or equal to this connects. 0 = exact contact only. */
  reachNm: number;
  /** False when the point is already on the net of either route endpoint. */
  foreign: boolean;
  /** Part owning the pin, when the point is a part pin. */
  partId?: string;
}

const PRIMITIVE_PIN_PREFIX = "primitive:";

export function primitivePinIdOf(primitiveId: string): string {
  return `${PRIMITIVE_PIN_PREFIX}${primitiveId}`;
}

/**
 * Every point that would connect to a wire touching it, except the points the
 * route starts and ends on. `wires` are the wires whose ends count. Net
 * membership comes from `projection.nets`; a point on no known net is foreign.
 */
export function collectConnectionHazards(
  projection: DesignerSchematicProjection,
  opts: {
    sourcePinId: string;
    targetPinId: string;
    /** Wire the route ends on, when it taps one between its pins. */
    targetWireId?: string;
    wires?: DesignerSchematicProjection["wires"];
  },
): ConnectionHazard[] {
  const netByMember = new Map<string, string>();
  for (const net of projection.nets) {
    for (const id of net.pinIds) netByMember.set(id, net.id);
    for (const id of net.wireIds) netByMember.set(id, net.id);
    for (const id of net.labelIds) netByMember.set(id, net.id);
    for (const id of net.primitiveIds)
      netByMember.set(primitivePinIdOf(id), net.id);
  }
  const ownNets = new Set<string>();
  for (const id of [opts.sourcePinId, opts.targetPinId, opts.targetWireId]) {
    const net = id === undefined ? undefined : netByMember.get(id);
    if (net !== undefined) ownNets.add(net);
  }
  const isForeign = (memberId: string): boolean => {
    const net = netByMember.get(memberId);
    return net === undefined || !ownNets.has(net);
  };

  const hazards: ConnectionHazard[] = [];
  const isEndpoint = (id: string) =>
    id === opts.sourcePinId || id === opts.targetPinId;
  for (const part of projection.parts) {
    for (const pin of part.pins) {
      if (isEndpoint(pin.id)) continue;
      hazards.push({
        point: pin.worldPositionNm,
        reachNm: 0,
        foreign: isForeign(pin.id),
        partId: part.id,
      });
    }
  }
  for (const primitive of projection.primitives) {
    const id = primitivePinIdOf(primitive.id);
    if (isEndpoint(id)) continue;
    hazards.push({
      point: primitive.positionNm,
      reachNm: 0,
      foreign: isForeign(id),
    });
  }
  for (const label of projection.labels) {
    hazards.push({
      point: label.positionNm,
      reachNm: SCHEMATIC_LABEL_ATTACH_TOLERANCE_NM,
      foreign: isForeign(label.id),
    });
  }
  for (const wire of opts.wires ?? projection.wires) {
    const ends = [
      { pinId: wire.sourcePinId, point: wire.pointsNm[0] },
      { pinId: wire.targetPinId, point: wire.pointsNm.at(-1) },
    ];
    // A wire on one of the route's own pins is on its net whatever `nets` says.
    const foreign =
      !isEndpoint(wire.sourcePinId) &&
      !isEndpoint(wire.targetPinId) &&
      isForeign(wire.id);
    for (const { pinId, point } of ends) {
      if (!point || isEndpoint(pinId)) continue;
      hazards.push({ point, reachNm: 0, foreign });
    }
  }
  return hazards;
}

/** Chebyshev distance: how far a square keepout around `a` may grow before it
 *  reaches `b`. */
export function chebyshevDistance(a: Point, b: Point): number {
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

/** Is `point` within `reachNm` of the axis-aligned segment a–b? Exact. */
export function segmentWithinReach(
  a: Point,
  b: Point,
  point: Point,
  reachNm: number,
): boolean {
  const cx = Math.max(Math.min(a.x, b.x), Math.min(point.x, Math.max(a.x, b.x)));
  const cy = Math.max(Math.min(a.y, b.y), Math.min(point.y, Math.max(a.y, b.y)));
  const dx = point.x - cx;
  const dy = point.y - cy;
  if (Math.abs(dx) > reachNm || Math.abs(dy) > reachNm) return false;
  return dx * dx + dy * dy <= reachNm * reachNm;
}

/**
 * True when the orthogonal path connects to the hazard. A hazard already in
 * reach of either path end is not caused by the route — the endpoint itself is
 * connected to it — so it never counts.
 */
export function pathTouchesHazard(
  path: readonly Point[],
  hazard: ConnectionHazard,
): boolean {
  const first = path[0];
  const last = path.at(-1);
  if (!first || !last) return false;
  const { point, reachNm } = hazard;
  if (
    segmentWithinReach(first, first, point, reachNm) ||
    segmentWithinReach(last, last, point, reachNm)
  )
    return false;
  for (let index = 1; index < path.length; index += 1) {
    if (segmentWithinReach(path[index - 1]!, path[index]!, point, reachNm))
      return true;
  }
  return false;
}

/** True when the path would join a net that neither endpoint belongs to. */
export function pathJoinsForeignNet(
  path: readonly Point[],
  hazards: readonly ConnectionHazard[],
): boolean {
  return hazards.some(
    (hazard) => hazard.foreign && pathTouchesHazard(path, hazard),
  );
}

/**
 * The projection with pins and primitives at the positions a move is about to
 * give them. Routing against the pre-move positions would dodge pins that are
 * no longer there and run over the ones that have just arrived.
 */
export function withPinPositions(
  projection: DesignerSchematicProjection,
  nextByPinId: ReadonlyMap<string, Point>,
): DesignerSchematicProjection {
  if (nextByPinId.size === 0) return projection;
  return {
    ...projection,
    parts: projection.parts.map((part) =>
      part.pins.some((pin) => nextByPinId.has(pin.id))
        ? {
            ...part,
            pins: part.pins.map((pin) => {
              const next = nextByPinId.get(pin.id);
              return next ? { ...pin, worldPositionNm: { ...next } } : pin;
            }),
          }
        : part,
    ),
    primitives: projection.primitives.map((primitive) => {
      const next = nextByPinId.get(primitivePinIdOf(primitive.id));
      return next ? { ...primitive, positionNm: { ...next } } : primitive;
    }),
  };
}
