import { eq } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { DesignerSchematicProjection } from "../../../sdks/designer/types";
import { planPinMove } from "../../../shared/schematic-routing/move-plan";
import { CircuitChangeRefusal } from "./net-merge-guard";
import { asNumber, asRecord } from "./value-guards";
import { schematicLabels, schematicPrimitives, schematicWires } from "./schema";
import {
  orthogonalProjection,
  pointKey,
  sanitizePath,
  type Point,
} from "./routing/manhattan";

type DbClient = BetterSQLite3Database<Record<string, unknown>>;

// Re-export shared helpers consumed elsewhere (command-executor imports
// `sanitizePath` from this module).
export { sanitizePath };

export function parseWirePointsJson(pointsJson: string): Point[] {
  const parsed = JSON.parse(pointsJson) as unknown;
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed
    .map((point) => {
      const record = asRecord(point);
      const x = asNumber(record?.x);
      const y = asNumber(record?.y);
      return x === null || y === null ? null : { x, y };
    })
    .filter((point): point is Point => point !== null);
}

export function insertVertexOnWire(
  points: Point[],
  point: Point,
): { points: Point[]; insertIndex: number } | null {
  if (points.length < 2) {
    return null;
  }

  let bestIndex = -1;
  let bestPoint: Point | null = null;
  let bestDistanceSq: bigint | null = null;
  for (let index = 1; index < points.length; index += 1) {
    const prev = points[index - 1];
    const curr = points[index];
    if (!prev || !curr) continue;
    const projection = orthogonalProjection(point, prev, curr);
    if (bestDistanceSq === null || projection.distanceSq < bestDistanceSq) {
      bestDistanceSq = projection.distanceSq;
      bestPoint = projection.point;
      bestIndex = index;
    }
  }

  if (!bestPoint || bestIndex < 1) return null;
  const result = [...points];
  const prev = result[bestIndex - 1];
  const curr = result[bestIndex];
  if (!prev || !curr) return null;
  if (pointKey(prev) === pointKey(bestPoint))
    return { points: result, insertIndex: bestIndex - 1 };
  if (pointKey(curr) === pointKey(bestPoint))
    return { points: result, insertIndex: bestIndex };
  result.splice(bestIndex, 0, { x: bestPoint.x, y: bestPoint.y });
  return { points: result, insertIndex: bestIndex };
}

/**
 * Persist what follows from moving `nextByPinId`: wires, labels, flags. Throws
 * `CircuitChangeRefusal` when a wire has no way left that keeps the nets apart.
 */
export function updateConnectedWireGeometry(params: {
  tx: DbClient;
  nextByPinId: ReadonlyMap<string, Point>;
  timestamp: string;
  /** The schematic as it was before the move. */
  projection: DesignerSchematicProjection;
}): void {
  const { tx, nextByPinId, timestamp, projection } = params;
  const plan = planPinMove(projection, nextByPinId);
  if ([...plan.wires.values()].some((wire) => wire.joinsForeignNet))
    throw new CircuitChangeRefusal();
  for (const [wireId, wire] of plan.wires) {
    tx.update(schematicWires)
      .set({
        pointsJson: JSON.stringify(wire.pointsNm),
        ...(wire.routeStatus !== undefined
          ? { routeStatus: wire.routeStatus }
          : {}),
        updatedAt: timestamp,
      })
      .where(eq(schematicWires.id, wireId))
      .run();
  }
  moveLabelsTo(tx, plan.labels, timestamp);
  for (const [primitiveId, point] of plan.primitives) {
    tx.update(schematicPrimitives)
      .set({ positionXNm: point.x, positionYNm: point.y, updatedAt: timestamp })
      .where(eq(schematicPrimitives.id, primitiveId))
      .run();
  }
}

export function moveLabelsTo(
  tx: DbClient,
  positions: ReadonlyMap<string, Point>,
  timestamp: string,
): void {
  for (const [labelId, point] of positions) {
    tx.update(schematicLabels)
      .set({ xNm: point.x, yNm: point.y, updatedAt: timestamp })
      .where(eq(schematicLabels.id, labelId))
      .run();
  }
}
