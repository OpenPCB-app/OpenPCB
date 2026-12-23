/**
 * What follows when pins move: the wires on them re-route, and labels and flags
 * attached to them come along. One plan for the live drag preview and the commit, so
 * the canvas shows exactly what will be stored.
 */
import type { DesignerSchematicProjection } from "../../sdks/designer/types";
import {
  collectConnectionHazards,
  pathJoinsForeignNet,
  primitivePinIdOf,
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
  /** No path keeps the nets apart: this one would short them. */
  joinsForeignNet?: boolean;
}

export interface MovePlan {
  wires: Map<string, PlannedWire>;
  labels: Map<string, Point>;
  /** Flags that come along because they sit on a moved pin. */
  primitives: Map<string, Point>;
}

function rerouted(result: SchematicRouteResult): PlannedWire {
  return {
    pointsNm: simplifyCollinearPath(result.points),
    routeStatus: result.clean ? null : "colliding",
    ...(result.joinsForeignNet ? { joinsForeignNet: true } : {}),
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

const isShifted = (by: Point): boolean => by.x !== 0 || by.y !== 0;
const add = (point: Point, by: Point): Point => ({
  x: point.x + by.x,
  y: point.y + by.y,
});

/**
 * Power, ground and portal flags that sit right on a moving pin, with nothing
 * that stays behind at the same spot. The contact is their whole connection, so
 * they come along; left behind, the pin would drop off its supply.
 */
function flagsOnMovedPins(
  before: DesignerSchematicProjection,
  shifts: ReadonlyMap<string, Point>,
): Map<string, Point> {
  const at = ({ x, y }: Point) => `${x},${y}`;
  const leaving = new Map<string, Point>();
  const staying = new Set<string>();
  for (const part of before.parts)
    for (const pin of part.pins) {
      const by = shifts.get(pin.id);
      if (by) leaving.set(at(pin.worldPositionNm), by);
      else staying.add(at(pin.worldPositionNm));
    }
  const flags = new Map<string, Point>();
  for (const primitive of before.primitives) {
    if (primitive.kind === "junction") continue;
    const key = at(primitive.positionNm);
    const by = leaving.get(key);
    if (by && !staying.has(key) && !shifts.has(primitivePinIdOf(primitive.id)))
      flags.set(primitive.id, add(primitive.positionNm, by));
  }
  return flags;
}

/**
 * The part of a move that needs no routing: wires that stay or move as they are,
 * and labels with a known new place — those on a moved pin or a translated wire.
 * Labels on a wire about to be re-routed have none yet; they are left out of the
 * scene, so nothing dodges the spot they are about to leave.
 */
function settle(
  before: DesignerSchematicProjection,
  moved: DesignerSchematicProjection,
  attachments: ReturnType<typeof labelAttachments>,
  shifts: ReadonlyMap<string, Point>,
  translated: ReadonlyMap<string, Point>,
  attached: ReadonlySet<string>,
): {
  projection: DesignerSchematicProjection;
  settled: Wire[];
  labels: Map<string, Point>;
  undecided: Set<string>;
} {
  const labels = new Map<string, Point>();
  const undecided = new Set<string>();
  for (const attachment of attachments) {
    const by =
      "pinId" in attachment
        ? shifts.get(attachment.pinId)
        : translated.get(attachment.wireId);
    if (by && isShifted(by))
      labels.set(attachment.labelId, add(attachment.anchor, by));
    else if ("wireId" in attachment && attached.has(attachment.wireId))
      undecided.add(attachment.labelId);
  }
  return {
    projection: {
      ...moved,
      labels: moved.labels
        .filter((label) => !undecided.has(label.id))
        .map((label) => ({
          ...label,
          positionNm: labels.get(label.id) ?? label.positionNm,
        })),
    },
    settled: before.wires
      .filter((wire) => !attached.has(wire.id))
      .map((wire) => {
        const by = translated.get(wire.id);
        return by
          ? { ...wire, pointsNm: wire.pointsNm.map((point) => add(point, by)) }
          : wire;
      }),
    labels,
    undecided,
  };
}

/**
 * Plan a move of `nextByPinId` (part pins and `primitive:<id>` points). Pass
 * everything that moves in one call: only then is a wire between two moved
 * parts known to move as a whole.
 */
export function planPinMove(
  before: DesignerSchematicProjection,
  nextByPinId: ReadonlyMap<string, Point>,
): MovePlan {
  const plan: MovePlan = {
    wires: new Map(),
    labels: new Map(),
    primitives: new Map(),
  };
  const shifts = new Map<string, Point>();
  const noteShift = (id: string, was: Point) => {
    const next = nextByPinId.get(id);
    if (next) shifts.set(id, { x: next.x - was.x, y: next.y - was.y });
  };
  for (const part of before.parts)
    for (const pin of part.pins) noteShift(pin.id, pin.worldPositionNm);
  for (const primitive of before.primitives)
    noteShift(primitivePinIdOf(primitive.id), primitive.positionNm);
  if (![...shifts.values()].some(isShifted)) return plan;

  const next = new Map(nextByPinId);
  plan.primitives = flagsOnMovedPins(before, shifts);
  for (const [id, to] of plan.primitives) {
    const from = before.primitives.find((primitive) => primitive.id === id)!;
    const pinId = primitivePinIdOf(id);
    next.set(pinId, to);
    shifts.set(pinId, {
      x: to.x - from.positionNm.x,
      y: to.y - from.positionNm.y,
    });
  }

  // A wire whose two ends move alike moves as it is, corners and all — unless
  // it would come to lie on another net that stayed behind.
  const moved = withPinPositions(before, next);
  const attached = new Set<string>();
  const translated = new Map<string, Point>();
  for (const wire of before.wires) {
    const source = shifts.get(wire.sourcePinId);
    const target = shifts.get(wire.targetPinId);
    if (!source && !target) continue;
    if (source && target && source.x === target.x && source.y === target.y)
      translated.set(wire.id, source);
    else attached.add(wire.id);
  }
  const attachments = labelAttachments(before);
  let scene = settle(before, moved, attachments, shifts, translated, attached);
  const clashing = scene.settled.filter(
    (wire) =>
      translated.has(wire.id) &&
      pathJoinsForeignNet(
        wire.pointsNm,
        collectConnectionHazards(scene.projection, {
          sourcePinId: wire.sourcePinId,
          targetPinId: wire.targetPinId,
          wires: scene.settled,
        }),
      ),
  );
  if (clashing.length > 0) {
    for (const { id } of clashing) {
      translated.delete(id);
      attached.add(id);
    }
    scene = settle(before, moved, attachments, shifts, translated, attached);
  }
  const { projection, settled, undecided } = scene;
  for (const [id, point] of scene.labels) plan.labels.set(id, point);
  for (const wire of settled)
    if (translated.has(wire.id))
      plan.wires.set(wire.id, {
        pointsNm: wire.pointsNm,
        routeStatus: undefined,
      });

  // The others re-route one after another. Until its turn comes a wire still
  // has its STALE path, which must not act as a wall.
  for (const wire of before.wires) {
    if (!attached.has(wire.id)) continue;
    const source = next.get(wire.sourcePinId) ?? wire.pointsNm[0];
    const target = next.get(wire.targetPinId) ?? wire.pointsNm.at(-1);
    if (!source || !target) continue;
    const planned = planWire(projection, wire, source, target, settled);
    plan.wires.set(wire.id, planned);
    settled.push({ ...wire, pointsNm: planned.pointsNm });
  }
  const followed = followLabels({
    attachments: attachments.filter(({ labelId }) => undecided.has(labelId)),
    wiresBefore: before.wires,
    after: { ...projection, wires: settled },
  });
  for (const [id, point] of followed) plan.labels.set(id, point);
  return plan;
}
