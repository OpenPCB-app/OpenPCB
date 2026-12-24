/**
 * `refresh_part_footprint`: re-snapshot the library's CURRENT footprint (the
 * default, or the one chosen per part) onto schematic parts. Position/rotation/pins stay; the PCB placement follows
 * on the next PCB sync (which keeps its position and refreshes its footprint).
 * Undo is the dispatcher's whole-projection patch diff — nothing to do here.
 *
 * Refuses (nothing written) when a net-connected pin has no pad in the new
 * footprint; unconnected pins may lack pads.
 */

import { and, eq } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type {
  DesignerDerivedNet,
  DesignerDispatchResult,
  DesignerPlacedPart,
  DesignerSchematicProjection,
  LibraryComponentPlacementDetail,
} from "../../../../sdks";
import { pinPadResolver } from "../../../../shared/pcb-connectivity/pin-pads";
import { netIsConnected } from "../erc/erc-engine";
import { schematicParts } from "../schema";
import {
  componentNotFound,
  entityNotFound,
  footprintPinMismatch,
} from "../results";

type DbClient = BetterSQLite3Database<Record<string, unknown>>;

/** Pin id to net, for every pin that is connected to anything. */
export function connectedNets(
  projection: DesignerSchematicProjection,
): Map<string, DesignerDerivedNet> {
  const connected = new Map<string, DesignerDerivedNet>();
  for (const net of projection.nets) {
    if (!netIsConnected(net)) continue;
    for (const pinId of net.pinIds) connected.set(pinId, net);
  }
  return connected;
}

/** Numbers of the `connected` pins that have no pad in the footprint of `detail`. */
export function missingPinNumbers(
  part: DesignerPlacedPart,
  detail: LibraryComponentPlacementDetail,
  connected: { has(pinId: string): boolean },
): string[] {
  const padNumbers = new Set(
    (detail.footprint.preview?.pads ?? []).map((pad) => pad.number.trim()),
  );
  const padsForPin = pinPadResolver(detail.footprint.pinMap);
  const missing: string[] = [];
  for (const pin of part.pins) {
    const number = pin.number?.trim();
    if (!number || !connected.has(pin.id)) continue;
    // Every mapped pad must exist: a pin that keeps its lead but loses its tab
    // is still missing copper.
    const pads = padsForPin(number);
    if (pads.length === 0 || pads.some((pad) => !padNumbers.has(pad))) {
      missing.push(number);
    }
  }
  return missing;
}

/** Returns a failure result, or null when every part was refreshed. */
export function applyRefreshPartFootprint(params: {
  tx: DbClient;
  designId: string;
  timestamp: string;
  projection: DesignerSchematicProjection;
  partIds: string[];
  footprintIds?: Readonly<Record<string, string>>;
  /** By part id. */
  details: ReadonlyMap<string, LibraryComponentPlacementDetail>;
}): DesignerDispatchResult | null {
  const { tx, designId, timestamp, projection, partIds, footprintIds, details } =
    params;
  if (partIds.length === 0) return entityNotFound("", "part");
  const connected = connectedNets(projection);
  const updates: Array<{ partId: string; footprintJson: string }> = [];
  for (const partId of partIds) {
    const part = projection.parts.find((p) => p.id === partId);
    if (!part) return entityNotFound(partId, "part");
    const detail = details.get(partId);
    const footprintId = footprintIds?.[partId];
    if (!detail) {
      return footprintId
        ? { ok: false, code: "FOOTPRINT_NOT_AVAILABLE", partId, footprintId }
        : componentNotFound(part.componentId);
    }
    const missing = missingPinNumbers(part, detail, connected);
    if (missing.length > 0) return footprintPinMismatch(partId, missing);
    updates.push({
      partId,
      footprintJson: JSON.stringify(detail.footprint),
    });
  }
  for (const update of updates) {
    tx.update(schematicParts)
      .set({ footprintSnapshotJson: update.footprintJson, updatedAt: timestamp })
      .where(
        and(
          eq(schematicParts.designId, designId),
          eq(schematicParts.id, update.partId),
        ),
      )
      .run();
  }
  return null;
}
