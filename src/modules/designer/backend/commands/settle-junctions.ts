import { asc, eq, sql } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type {
  DesignerPrimitive,
  DesignerSchematicProjection,
} from "../../../../sdks";
import {
  pathTouchesPoint,
  simplifyCollinearPath,
} from "../../../../shared/schematic-routing/manhattan";
import { loadPrimitives, primitivePinId } from "../primitive-store";
import { schematicPrimitives, schematicWires } from "../schema";
import { parseWirePointsJson } from "../wire-geometry";
import { validateWirePath } from "./create-wire";

type DbClient = BetterSQLite3Database<Record<string, unknown>>;
type Point = { x: number; y: number };

interface WireEnd {
  id: string;
  sourcePinId: string;
  targetPinId: string;
  pointsNm: Point[];
  colliding: boolean;
}

/**
 * Tidy the junction nodes a delete has touched.
 *
 * A junction node only exists to hold wire ends together and it has no symbol
 * of its own, so one that is left over cannot be seen or picked:
 *  - no wire left: the node goes too;
 *  - two wires left: they become one wire again, unless a third wire passes
 *    the spot, because then the node is what connects it.
 * When the node itself was deleted, the wires that run straight through it are
 * kept as one wire, or else the two oldest. Only a branch that is left over, and
 * would end nowhere, is removed.
 *
 * Runs once per user action, after all its deletes: joining wires in between
 * would take away a wire that a later step of the same action names.
 */
export function settleJunctions(params: {
  tx: DbClient;
  designId: string;
  before: DesignerSchematicProjection;
  timestamp: string;
}): void {
  const { tx, designId, before, timestamp } = params;
  // Oldest first: a joined wire keeps the id of the older one.
  const wires: WireEnd[] = tx
    .select()
    .from(schematicWires)
    .where(eq(schematicWires.designId, designId))
    .orderBy(asc(schematicWires.createdAt), sql`rowid`)
    .all()
    .map((row) => ({
      id: row.id,
      sourcePinId: row.sourcePinId,
      targetPinId: row.targetPinId,
      pointsNm: parseWirePointsJson(row.pointsJson),
      colliding: row.routeStatus === "colliding",
    }));
  const existingNodes = new Set(
    loadPrimitives(tx, designId).map((primitive) => primitive.id),
  );
  const nodeByPin = new Map(
    before.primitives
      .filter((primitive) => primitive.kind === "junction")
      .map((node) => [primitivePinId(node.id), node] as const),
  );

  const removeWire = (wire: WireEnd) => {
    wires.splice(wires.indexOf(wire), 1);
    tx.delete(schematicWires).where(eq(schematicWires.id, wire.id)).run();
  };
  const removeNode = (node: DesignerPrimitive) => {
    tx.delete(schematicPrimitives)
      .where(eq(schematicPrimitives.id, node.id))
      .run();
  };
  /** Replace two wires that end on `pinId` by one. False when that is no wire. */
  const join = (older: WireEnd, newer: WireEnd, pinId: string): boolean => {
    const [first, second] = [awayFrom(older, pinId), awayFrom(newer, pinId)];
    if (first.farPinId === second.farPinId) return false;
    // Both runs contain the node; it stays in the path once.
    const path = [...first.points.reverse(), ...second.points.slice(1)];
    if (validateWirePath(path)) return false;
    const pointsNm = simplifyCollinearPath(path);
    older.sourcePinId = first.farPinId;
    older.targetPinId = second.farPinId;
    older.pointsNm = pointsNm;
    older.colliding ||= newer.colliding;
    tx.update(schematicWires)
      .set({
        sourcePinId: older.sourcePinId,
        targetPinId: older.targetPinId,
        pointsJson: JSON.stringify(pointsNm),
        routeStatus: older.colliding ? "colliding" : null,
        updatedAt: timestamp,
      })
      .where(eq(schematicWires.id, older.id))
      .run();
    removeWire(newer);
    return true;
  };

  const remaining = new Set(wires.map((wire) => wire.id));
  const lostAWire = new Set(
    before.wires
      .filter((wire) => !remaining.has(wire.id))
      .flatMap((wire) => [wire.sourcePinId, wire.targetPinId]),
  );
  const queue = [...nodeByPin].flatMap(([pinId, node]) =>
    lostAWire.has(pinId) || !existingNodes.has(node.id) ? [pinId] : [],
  );
  for (let pinId = queue.shift(); pinId; pinId = queue.shift()) {
    const node = nodeByPin.get(pinId)!;
    const ends = () =>
      wires.filter(
        (wire) => wire.sourcePinId === pinId || wire.targetPinId === pinId,
      );
    if (existingNodes.has(node.id)) {
      const [first, second, ...more] = ends();
      if (!first) removeNode(node);
      else if (
        second &&
        more.length === 0 &&
        !wires.some(
          (wire) =>
            wire !== first &&
            wire !== second &&
            pathTouchesPoint(wire.pointsNm, node.positionNm),
        ) &&
        join(first, second, pinId)
      )
        removeNode(node);
      continue;
    }
    const joinPair = (fits: (a: WireEnd, b: WireEnd) => boolean): boolean =>
      ends().some((a, index, all) =>
        all.slice(index + 1).some((b) => fits(a, b) && join(a, b, pinId!)),
      );
    while (joinPair((a, b) => runsStraightOn(a, b, pinId!)));
    joinPair(() => true);
    for (const branch of ends()) {
      const { farPinId } = awayFrom(branch, pinId);
      removeWire(branch);
      if (nodeByPin.has(farPinId)) queue.push(farPinId);
    }
  }
}

/** The wire seen from one end: its points from there on, and its other pin. */
function awayFrom(
  wire: WireEnd,
  pinId: string,
): { points: Point[]; farPinId: string } {
  return wire.sourcePinId === pinId
    ? { points: [...wire.pointsNm], farPinId: wire.targetPinId }
    : { points: [...wire.pointsNm].reverse(), farPinId: wire.sourcePinId };
}

function runsStraightOn(a: WireEnd, b: WireEnd, pinId: string): boolean {
  const heading = (wire: WireEnd) => {
    const [from, to] = awayFrom(wire, pinId).points;
    return from && to
      ? { x: Math.sign(to.x - from.x), y: Math.sign(to.y - from.y) }
      : { x: 0, y: 0 };
  };
  const [one, other] = [heading(a), heading(b)];
  return (
    (one.x !== 0 || one.y !== 0) &&
    one.x + other.x === 0 &&
    one.y + other.y === 0
  );
}
