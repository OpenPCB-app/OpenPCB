/**
 * Copy a whole design under new ids, to try a variant without touching the original.
 *
 * What belongs to the drawing and the board comes along: schematic, board, rules, BOM entries and
 * the names and history of the nets. What belongs to the original stays with it: undo history,
 * comments, the cloud link and the last DRC result.
 */
import { eq, sql } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { DesignerCopyDesignResult } from "../../../sdks/designer";
import { resolveIdentityMode } from "./net-identity/mode";
import { designNetSalt } from "./net-identity/types";
import { asRecord } from "./value-guards";
import {
  bomOverrides,
  designHeads,
  netIdentityQuarantine,
  netIdentityRetired,
  netIdentityState,
  pcbEntities,
  schematicLabels,
  schematicParts,
  schematicPins,
  schematicPrimitives,
  schematicWires,
} from "./schema";

type DbClient = BetterSQLite3Database<Record<string, unknown>>;
type Row = Record<string, unknown>;
type DesignTable = SQLiteTable & { designId: SQLiteColumn };

/** Rows with an `id` of their own; an id is unique over all designs. */
const ENTITY_TABLES: DesignTable[] = [
  schematicParts,
  schematicPins,
  schematicWires,
  schematicLabels,
  schematicPrimitives,
  pcbEntities,
  bomOverrides,
];
const NET_TABLES: DesignTable[] = [netIdentityState, netIdentityRetired, netIdentityQuarantine];

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** In the order they were made, which is the order they are read in. */
function rowsOf(tx: DbClient, table: DesignTable, designId: string): Row[] {
  return tx.select().from(table).where(eq(table.designId, designId)).orderBy(sql`rowid`).all() as Row[];
}

/**
 * A new id for each id of the design, in the same order: whatever is sorted by id, such as the
 * findings of a check, comes out in the same order for the copy.
 */
function newIds(designId: string, copyId: string, rows: readonly Row[]): Map<string, string> {
  const old = new Set(rows.flatMap((row) => String(row.id).toLowerCase().match(UUID) ?? []));
  old.delete(designId.toLowerCase());
  const fresh = Array.from(old, () => crypto.randomUUID() as string).sort();
  return new Map([...[...old].sort().map((id, index) => [id, fresh[index]!] as const), [designId.toLowerCase(), copyId]]);
}

/** Waivers name findings by a hash over ids, so they mean nothing in the copy. */
function withoutWaivers(row: Row): { row: Row; dropped: number } {
  if (row.kind !== "board_settings") return { row, dropped: 0 };
  const settings = asRecord(JSON.parse(String(row.payloadJson)));
  const viewState = asRecord(settings?.viewState);
  const waived = viewState?.drcWaivedViolationIds;
  if (!Array.isArray(waived) || waived.length === 0) return { row, dropped: 0 };
  const payload = { ...settings, viewState: { ...viewState, drcWaivedViolationIds: [] } };
  return { row: { ...row, payloadJson: JSON.stringify(payload) }, dropped: waived.length };
}

export function copyDesignRows(
  tx: DbClient,
  designId: string,
  input: { id: string; name: string; timestamp: string },
): DesignerCopyDesignResult {
  const source = tx.select().from(designHeads).where(eq(designHeads.id, designId)).get();
  if (!source) return { ok: false, code: "DESIGN_NOT_FOUND" };
  // Without durable nets the copper is bound to nets by names that are worked out on each read.
  if (resolveIdentityMode(tx, designId).mode !== "durable") return { ok: false, code: "NETS_NEED_REPAIR" };

  const entities = ENTITY_TABLES.map((table) => ({ table, rows: rowsOf(tx, table, designId) }));
  const ids = newIds(designId, input.id, entities.flatMap(({ rows }) => rows));
  const [oldNets, newNets] = [`net:${designNetSalt(designId)}:`, `net:${designNetSalt(input.id)}:`];
  const renamed = (value: unknown): unknown =>
    typeof value === "string"
      ? value.replace(UUID, (id) => ids.get(id.toLowerCase()) ?? id).replaceAll(oldNets, newNets)
      : value;
  const copied = (row: Row): Row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, renamed(value)]));

  tx.insert(designHeads).values({
    id: input.id, name: input.name, revision: source.revision, createdAt: input.timestamp, updatedAt: input.timestamp,
  }).run();
  let droppedWaivers = 0;
  for (const { table, rows } of entities) {
    for (const row of rows) {
      const { row: kept, dropped } = withoutWaivers(row);
      droppedWaivers += dropped;
      const next = copied(kept);
      // Every id OpenPCB makes has a UUID in it. Anything else would name one row in two designs.
      if (next.id === row.id) throw new Error(`Design ${designId} has an entity with an id that cannot be copied: ${String(row.id)}`);
      tx.insert(table).values(next as never).run();
    }
  }
  for (const table of NET_TABLES) {
    for (const row of rowsOf(tx, table, designId)) tx.insert(table).values(copied(row) as never).run();
  }
  return {
    ok: true,
    design: { id: input.id, name: input.name, revision: source.revision, createdAt: input.timestamp, updatedAt: input.timestamp },
    droppedWaivers,
  };
}
