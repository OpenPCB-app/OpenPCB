import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { CoreBackendModuleContext } from "../../../../core/contracts/modules/backend-module";
import type { FootprintRenderModel } from "../../../../shared/rendering/types";
import type { LibraryFootprintMatch, LibraryFootprintSearch } from "../../../../sdks/library";
import { isFootprintRenderModel } from "../footprint-render-model";
import { getDb } from "../queries";
import { classifyFootprintDataJson } from "../qualification/footprint-qualifications";
import { footprints } from "../schema";
import { classifyFootprintData } from "./footprint-frame-class";
import { ImportValidationError } from "./import-validation-error";
import { UnqualifiedGeneratorError } from "./unqualified-generator-error";

const MAX_LISTED = 8;
/** At least half of what was asked for must be in the name. */
const MIN_LIKENESS = 0.5;

type FootprintRow = typeof footprints.$inferSelect;

export interface ReusableFootprint {
  id: string;
  name: string;
  preview: FootprintRenderModel;
}

/** A footprint of the library that a new component may share, by id or exact name. */
export function findReusableFootprint(ctx: CoreBackendModuleContext, wanted: string): ReusableFootprint {
  const name = wanted.trim();
  const rows = getDb(ctx).select().from(footprints).where(or(eq(footprints.id, name), sql`lower(${footprints.name}) = lower(${name})`)).all();
  const choices = withoutCopies(rows);
  if (choices.length === 0) {
    const near = [...new Set(rankedNames(ctx, name).map((row) => row.name))].slice(0, MAX_LISTED);
    throw new ImportValidationError(`The library has no footprint "${name}".${near.length ? ` Near matches: ${near.join(", ")}.` : " No name is near it."}`);
  }
  const row = rows.find((item) => item.id === name) ?? choices[0]!;
  if (choices.length > 1 && row.id !== name) {
    throw new ImportValidationError(`${choices.length} different footprints are named "${name}". Give the id: ${choices.slice(0, MAX_LISTED).map((item) => item.id).join(", ")}.`);
  }
  const { preview, obstacle } = inspected(row);
  if (obstacle) throw obstacle;
  return { id: row.id, name: row.name, preview: preview! };
}

/** Of two different footprints with one name nobody could say which is meant; a copy is no other footprint. */
export function assertNewFootprintName(ctx: CoreBackendModuleContext, name: string, { pads }: FootprintRenderModel): void {
  const namesakes = getDb(ctx).select().from(footprints).where(sql`lower(${footprints.name}) = lower(${name})`).all();
  if (namesakes.every((row) => contentKey(row) === JSON.stringify(pads))) return;
  throw new ImportValidationError(`The library has a footprint "${name}" already, with other pads. Give this one another name, or take that one with existing.`);
}

/** Footprints by name, the nearest first; without a query all of them by name. */
export function searchFootprints(ctx: CoreBackendModuleContext, { query, padCount, limit }: LibraryFootprintSearch): { footprints: LibraryFootprintMatch[]; total: number } {
  const ranked = rankedNames(ctx, query?.trim() ?? "", padCount === undefined ? undefined : sql`${COPPER_PADS} = ${padCount}`);
  const ids = ranked.slice(0, limit).map((row) => row.id);
  const rows = getDb(ctx).select().from(footprints).where(inArray(footprints.id, ids)).all().sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  return {
    total: ranked.length,
    footprints: rows.map((row) => {
      const { preview, obstacle } = inspected(row);
      return { id: row.id, name: row.name, preview, unusable: obstacle?.message ?? null };
    }),
  };
}

const PADS = sql`json_extract(${footprints.dataJson}, '$.normalized.preview.pads')`;
/** The list of pads has the non-plated holes too. */
const COPPER_PADS = sql`(SELECT count(*) FROM json_each(${PADS}) WHERE json_extract(value, '$.plated') IS NOT 0)`;

/** Copies of one footprint are one row. */
function rankedNames(ctx: CoreBackendModuleContext, query: string, condition?: SQL): Array<{ id: string; name: string }> {
  const wanted = nameParts(query);
  return getDb(ctx).select({ id: sql<string>`min(${footprints.id})`, name: footprints.name }).from(footprints).where(and(sql`json_array_length(${PADS}) > 0`, condition))
    .groupBy(sql`lower(${footprints.name})`, PADS).all()
    .map((row) => ({ ...row, likeness: likeness(wanted, nameParts(row.name)) }))
    .filter((row) => row.likeness >= MIN_LIKENESS)
    .sort((a, b) => b.likeness - a.likeness || (wanted.length ? a.name.length - b.name.length : 0) || a.name.localeCompare(b.name));
}

/** "SOIC-8_3.9x4.9mm" is soic, 8, 3, 9, x, 4, 9, mm. */
const nameParts = (name: string) => name.toLowerCase().match(/[a-z]+|\d+/g) ?? [];

/** Share of the wanted parts that the name has; the start of a part counts for less. */
function likeness(wanted: readonly string[], parts: readonly string[]): number {
  if (wanted.length === 0) return 1;
  const found = wanted.map((part) => (parts.includes(part) ? 1 : part.length > 1 && parts.some((other) => other.startsWith(part)) ? 0.75 : 0) as number);
  return found.reduce((sum, value) => sum + value, 0) / wanted.length;
}

/** Copies of one footprint are the same choice. */
function withoutCopies(rows: readonly FootprintRow[]): FootprintRow[] {
  return [...new Map([...rows].reverse().map((row) => [`${row.name.toLowerCase()} ${contentKey(row)}`, row])).values()].reverse();
}

/** The drawing of a stored footprint, and why no other component may use it. */
function inspected(row: FootprintRow): { preview: FootprintRenderModel | null; obstacle: Error | null } {
  const data = JSON.parse(row.dataJson) as { normalized?: { preview?: unknown } };
  const preview = data.normalized?.preview;
  if (!isFootprintRenderModel(preview) || preview.pads.length === 0) return { preview: null, obstacle: new ImportValidationError(`${row.name} has no pads.`) };
  const { status, reason } = classifyFootprintDataJson(row.dataJson);
  if (status === "unqualified-generator") return { preview, obstacle: new UnqualifiedGeneratorError(`${row.name}: ${reason}`) };
  const frame = classifyFootprintData(data as Record<string, unknown>);
  if (frame.frameClass === "legacy-kicad-ydown" || frame.frameClass === "ambiguous") {
    return { preview, obstacle: new ImportValidationError(`${row.name} cannot be used: its KiCad pads may be stored mirrored (${frame.reason}).`) };
  }
  return { preview, obstacle: null };
}

function contentKey(row: FootprintRow): string {
  const { normalized } = JSON.parse(row.dataJson) as { normalized?: { preview?: { pads?: unknown } } };
  return JSON.stringify(normalized?.preview?.pads ?? row.id);
}
