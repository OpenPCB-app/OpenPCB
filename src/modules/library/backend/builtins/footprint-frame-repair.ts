/**
 * Converts library footprints that were stored in KiCad's Y-down frame (KF1 §6):
 * rows already in the database, on start-up, and rows arriving from an older
 * `.opclib`. Placed parts keep their own copy and are never changed here.
 */
import { existsSync } from "node:fs";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  parseKicadFootprint,
  parseSexpr,
  serializeSexpr,
  type SExpr,
} from "@openpcb/kicad-parsers";
import type { CoreBackendModuleContext } from "../../../../core/contracts/modules/backend-module";
import type { FootprintRenderModel } from "../../../../shared/rendering/types";
import { unplaceBoardFootprint } from "../../../../shared/kicad-frame/board-footprint-unplace";
import { isFootprintRenderModel } from "../footprint-render-model";
import { classifyFootprintData } from "../import/footprint-frame-class";
import {
  canonicalKicadFootprint,
  mirrorStoredFootprintModel,
} from "../import/kicad-footprint-canonical";
import { readPreviewFrame } from "../import/frame-qualification";
import { getDb, withLegacyPlating } from "../queries";
import {
  componentFootprints,
  components,
  footprintFrameBackups,
  footprints,
} from "../schema";

type LibraryDb = ReturnType<typeof getDb>;
type Data = Record<string, unknown>;

function record(value: unknown): Data {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Data)
    : {};
}

// ── One row ────────────────────────────────────────────────────────────────

/** A footprint lifted out of a board file carries the instance's own `(at …)`. */
function isBoardInstance(root: SExpr[]): boolean {
  return root.some(
    (node) =>
      Array.isArray(node) &&
      (node[0] === "at" || (node[0] === "layer" && node[1] === "B.Cu")),
  );
}

function padNumbers(model: FootprintRenderModel): string[] {
  return model.pads.map((pad) => pad.number).filter((n) => n.length > 0);
}

/** Every numbered pad the old model had is still there (a re-parse may add pads). */
function keepsPads(before: FootprintRenderModel, after: FootprintRenderModel) {
  const left = padNumbers(after);
  return padNumbers(before).every((number) => {
    const at = left.indexOf(number);
    if (at < 0) return false;
    left.splice(at, 1);
    return true;
  });
}

type Converted = { preview: FootprintRenderModel; raw: unknown };

/** Re-reads the stored KiCad text: also restores slots, offsets and lost pads. */
function convertFromSource(
  raw: Data,
  before: FootprintRenderModel,
): Converted | null {
  if (typeof raw.rawSource !== "string" || raw.rawSource.length === 0)
    return null;
  try {
    const root = parseSexpr(raw.rawSource);
    const source =
      Array.isArray(root) && isBoardInstance(root)
        ? serializeSexpr(unplaceBoardFootprint(root).node)
        : raw.rawSource;
    const { preview, raw: parsed } = canonicalKicadFootprint(
      parseKicadFootprint(source),
    );
    return keepsPads(before, preview) ? { preview, raw: parsed } : null;
  } catch {
    return null;
  }
}

/**
 * The canonical form of a Y-down footprint's `data_json`, or null when it is not
 * one, or when the result could not be proven against its KiCad source.
 */
export function convertLegacyFootprintData(data: Data): Data | null {
  if (classifyFootprintData(data).frameClass !== "legacy-kicad-ydown")
    return null;
  const normalized = record(data.normalized);
  const before = normalized.preview;
  if (!isFootprintRenderModel(before)) return null;
  const raw = record(data.raw);
  const candidates: Array<() => Converted | null> = [
    () => convertFromSource(raw, before),
    () => ({
      preview: mirrorStoredFootprintModel(withLegacyPlating(before, raw.pads)),
      raw: data.raw,
    }),
  ];
  for (const candidate of candidates) {
    const converted = candidate();
    if (!converted) continue;
    const next: Data = {
      ...data,
      normalized: {
        ...normalized,
        preview: converted.preview,
        padCount: converted.preview.pads.length,
      },
      raw: converted.raw,
      provenance: {
        ...record(data.provenance),
        frame: readPreviewFrame(converted.preview),
      },
    };
    if (classifyFootprintData(next).frameClass === "kicad-converted")
      return next;
  }
  return null;
}

// ── Pin maps that only worked because the footprint was mirrored ───────────

const SOT23_FOOTPRINT_ID = "openpcb.core.footprint.package.sot-23";

/**
 * The first core packs wired their SOT-23 transistors E-B-C. Real SOT-23 parts
 * (MMBT3904, MMBT3906, S8050) are B-E-C, and the mirrored footprint happened to
 * swap those two pads. With the footprint corrected the pin map has to follow.
 * Source: KiCad `Transistor_BJT` MMBT3904/MMBT3906 (`Q_NPN_BEC`, `Q_PNP_BEC`).
 */
const SOT23_BJT_COMPONENTS: Readonly<
  Record<string, { name: string; description: string }>
> = {
  "openpcb.core.transistor.npn-sot-23-ebc": {
    name: "NPN Transistor SOT-23 BEC",
    description: "NPN transistor, SOT-23, pad 1 base, pad 2 emitter, pad 3 collector",
  },
  "openpcb.core.transistor.pnp-sot-23-ebc": {
    name: "PNP Transistor SOT-23 BEC",
    description: "PNP transistor, SOT-23, pad 1 base, pad 2 emitter, pad 3 collector",
  },
};

const EBC_PIN_MAP = [
  { pinNumber: "1", padNumber: "2", pinName: "E" },
  { pinNumber: "2", padNumber: "1", pinName: "B" },
  { pinNumber: "3", padNumber: "3", pinName: "C" },
];

export function correctLegacyPinMaps(
  db: LibraryDb,
  convertedFootprintIds: ReadonlySet<string>,
): void {
  if (!convertedFootprintIds.has(SOT23_FOOTPRINT_ID)) return;
  for (const [componentId, text] of Object.entries(SOT23_BJT_COMPONENTS)) {
    const updated = db
      .update(componentFootprints)
      .set({ pinMapJson: JSON.stringify(EBC_PIN_MAP) })
      .where(
        and(
          eq(componentFootprints.componentId, componentId),
          eq(componentFootprints.footprintId, SOT23_FOOTPRINT_ID),
        ),
      )
      .run();
    if (updated.changes > 0)
      db.update(components).set(text).where(eq(components.id, componentId)).run();
  }
}

// ── The start-up pass ──────────────────────────────────────────────────────

/**
 * Copies the whole database next to itself, once, before the first rewrite.
 * Null for an in-memory database, which has nothing to lose.
 */
function snapshotDatabase(db: LibraryDb): string | null {
  const main = db
    .all<{ name: string; file: string | null }>(sql`PRAGMA database_list`)
    .find((entry) => entry.name === "main")?.file;
  if (!main) return null;
  const target = `${main}.before-footprint-conversion`;
  if (!existsSync(target)) db.run(sql`VACUUM INTO ${target}`);
  return target;
}

export interface FootprintFrameRepairReport {
  converted: number;
  /** KiCad-derived rows left as they are: their frame can't be proven. */
  unproven: string[];
}

/**
 * Converts every Y-down row, keeping its previous `data_json` once in
 * `library_footprint_frame_backups`. Converted rows carry a stamp and are not
 * looked at again, so a later start costs one query.
 */
export function repairLegacyFootprintFrames(
  ctx: CoreBackendModuleContext,
): FootprintFrameRepairReport {
  const db = getDb(ctx);
  const report: FootprintFrameRepairReport = { converted: 0, unproven: [] };
  const candidates = db
    .select({ id: footprints.id })
    .from(footprints)
    .where(
      sql`json_valid(${footprints.dataJson})
        AND json_extract(${footprints.dataJson}, '$.provenance.frame') IS NULL
        AND (json_extract(${footprints.dataJson}, '$.provenance.source') = 'kicad-derived'
          OR json_extract(${footprints.dataJson}, '$.provenance.sourceFormat') IN ('kicad_mod', 'kicad-mod', 'kicad_zip')
          OR json_type(${footprints.dataJson}, '$.raw.pads') = 'array')`,
    )
    .all()
    .map((row) => row.id);
  if (candidates.length === 0) return report;
  let snapshot: string | null;
  try {
    snapshot = snapshotDatabase(db);
  } catch (error) {
    // Without a backup nothing is rewritten; export stays blocked meanwhile.
    ctx.logger.error("library: footprint conversion skipped, no backup", {
      error: error instanceof Error ? error.message : String(error),
      footprints: candidates.length,
    });
    report.unproven = candidates;
    return report;
  }

  const convertedIds = new Set<string>();
  const now = new Date().toISOString();
  db.transaction((tx) => {
    const txDb = tx as typeof db;
    for (let i = 0; i < candidates.length; i += 200) {
      for (const row of txDb
        .select({ id: footprints.id, dataJson: footprints.dataJson })
        .from(footprints)
        .where(inArray(footprints.id, candidates.slice(i, i + 200)))
        .all()) {
        const data = record(JSON.parse(row.dataJson));
        const converted = convertLegacyFootprintData(data);
        if (!converted) {
          // A row that is already canonical but unstamped is fine as it is.
          if (classifyFootprintData(data).frameClass !== "kicad-converted")
            report.unproven.push(row.id);
          continue;
        }
        txDb
          .insert(footprintFrameBackups)
          .values({ footprintId: row.id, dataJson: row.dataJson, backedUpAt: now })
          .onConflictDoNothing()
          .run();
        txDb
          .update(footprints)
          .set({ dataJson: JSON.stringify(converted) })
          .where(eq(footprints.id, row.id))
          .run();
        convertedIds.add(row.id);
      }
    }
    correctLegacyPinMaps(txDb, convertedIds);
  });
  report.converted = convertedIds.size;
  if (report.converted > 0)
    ctx.logger.info("library: converted footprints from KiCad's Y-down frame", {
      count: report.converted,
      snapshot,
    });
  if (report.unproven.length > 0)
    ctx.logger.warn("library: footprints whose KiCad orientation is unproven", {
      footprintIds: report.unproven.slice(0, 20),
      count: report.unproven.length,
    });
  return report;
}
