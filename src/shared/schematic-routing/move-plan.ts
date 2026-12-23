/**
 * What follows when pins move: the wires on them re-route and the labels on
 * those wires come along. One plan for the live drag preview and the commit, so
 * the canvas shows exactly what will be stored.
 */
import type { DesignerSchematicProjection } from "../../sdks/designer/types";
import {
  collectConnectionHazards,
  pathJoinsForeignNet,
  withPinPositions,
} from "./connection-hazards";
import { followLabels, labelAttachments } from "./label-anchors";
import {
  buildManhattanPathThroughAnchors,
  simplifyCollinearPath,
  type Point,
} from "./manhattan";
import type { SchematicRouteResult } from "./schematic-autoroute";
import { routeWireAvoidingNets } from "./wire-obstacles";

type Wire = DesignerSchematicProjection["wires"][number];

export interface PlannedWire {
  pointsNm: Point[];
  /** null clears the stored flag; undefined leaves it as it was. */
  routeStatus: "colliding" | null | undefined;
}

export interface MovePlan {
  wires: Map<string, PlannedWire>;
  labels: Map<string, Point>;
}

function rerouted(result: SchematicRouteResult): PlannedWire {
  return {
    pointsNm: simplifyCollinearPath(result.points),
    routeStatus: result.clean ? null : "colliding",
  };
}

function planWire(
  projection: DesignerSchematicProjection,
  wire: Wire,
  source: Point,
  target: Point,
  settledWires: Wire[],
): PlannedWire {
  const route = {
    source,
    target,
    sourcePinId: wire.sourcePinId,
    targetPinId: wire.targetPinId,
    wires: settledWires,
  };
  // No user-placed corners: a plain pin-to-pin run is the router's to draw.
  if (wire.pointsNm.length <= 2)
    return rerouted(routeWireAvoidingNets(projection, route));
  // Corners are user intent — keep them and only re-join the moved ends, unless
  // that would run the wire over another net's pin: a move must not rewire the
  // circuit. The route flag is creation-time information; leave it.
  const kept = simplifyCollinearPath(
    buildManhattanPathThroughAnchors([
      source,
      ...wire.pointsNm.slice(1, -1),
      target,
    ]),
  );
  return pathJoinsForeignNet(kept, collectConnectionHazards(projection, route))
    ? rerouted(routeWireAvoidingNets(projection, route))
    : { pointsNm: kept, routeStatus: undefined };
}

/** Plan a move of `nextByPinId` (part pins and `primitive:<id>` points). */
export function planPinMove(
  before: DesignerSchematicProjection,
  nextByPinId: ReadonlyMap<string, Point>,
): MovePlan {
  const plan: MovePlan = { wires: new Map(), labels: new Map() };
  if (nextByPinId.size === 0) return plan;
  const projection = withPinPositions(before, nextByPinId);
  const isMoved = (wire: Wire) =>
    nextByPinId.has(wire.sourcePinId) || nextByPinId.has(wire.targetPinId);
  // Moved wires re-route one after another. Until its turn comes a wire still
  // has its STALE path, which must not act as a wall.
  const settled = projection.wires.filter((wire) => !isMoved(wire));
  for (const wire of projection.wires) {
    if (!isMoved(wire)) continue;
    const source = nextByPinId.get(wire.sourcePinId) ?? wire.pointsNm[0];
    const target = nextByPinId.get(wire.targetPinId) ?? wire.pointsNm.at(-1);
    if (!source || !target) continue;
    const planned = planWire(projection, wire, source, target, settled);
    plan.wires.set(wire.id, planned);
    settled.push({ ...wire, pointsNm: planned.pointsNm });
  }
  plan.labels = followLabels({
    attachments: labelAttachments(before),
    wiresBefore: before.wires,
    after: {
      ...projection,
      wires: projection.wires.map((wire) => ({
        ...wire,
        pointsNm: plan.wires.get(wire.id)?.pointsNm ?? wire.pointsNm,
      })),
    },
  });
  return plan;
}
