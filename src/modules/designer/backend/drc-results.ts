import { eq } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import {
  DRC_RULE_CLASSES,
  type DrcReport,
  type DrcRunEvidence,
  type DrcRuleClass,
  type DrcRuleCode,
  type DrcViolation,
  type ManufacturingDrcEvidence,
} from "../../../sdks/designer";
import { drcResults } from "./schema";
import {
  parseDrcAnchor,
  parseDrcRunEvidence,
} from "../../../shared/drc/run-evidence";
import { NON_OVERRIDABLE } from "../../../shared/drc/severity";
import { asRecord } from "./value-guards";

type DbClient = BetterSQLite3Database<Record<string, unknown>>;
type DrcResultRow = typeof drcResults.$inferSelect;

export interface SaveDrcOptions {
  ignoredRuleClasses: DrcRuleClass[];
  waivedIds: string[];
  /** Recorded for the export evidence (H19 §3.5); absent on older rows. */
  severityOverrides?: ManufacturingDrcEvidence["severityOverrides"];
  ruleSeverities?: ManufacturingDrcEvidence["ruleSeverities"];
}

export interface StoredDrcResult {
  report: DrcReport;
  ranAtRevision: number;
  ranAt: string;
  /** Null for a legacy row, or a stamp that does not describe this row. */
  provenance: DrcResultProvenance | null;
}

/**
 * What a stored result was computed over (H19 / OPENPCB-67 §3.5), persisted as
 * ONE JSON column so it is written atomically with the counts it describes.
 */
export interface DrcResultProvenance {
  v: 1;
  /**
   * Copies of the row's own `ran_at` / `ran_at_revision`. A binary that does
   * not stamp rewrites those columns but not this one, so its row fails the
   * comparison and reads as "no provenance" (downgrade/upgrade safety).
   */
  ranAt: string;
  ranAtRevision: number;
  /** `computeBoardContentDigest` of the run's projection. */
  contentDigest: string;
  /** `computeDrcOptionsDigest` of the run's projection. */
  optionsDigest: string;
  /** `drcEngineVersion(appVersion)`. */
  engineVersion: string;
  /** `digestRawFootprintEntries` of the entries the worker received. */
  rawFootprintDigest: string;
}

/** The part of the stamp the caller supplies; the row supplies the rest. */
export type DrcResultStamp = Omit<
  DrcResultProvenance,
  "v" | "ranAt" | "ranAtRevision"
>;

/**
 * Upsert the latest DRC result for a design (one row per design). Without a
 * stamp the column is written NULL, never left holding an older run's stamp.
 */
export function saveDrcResult(
  db: DbClient,
  designId: string,
  report: DrcReport,
  options: SaveDrcOptions,
  timestamp: string,
  provenance: DrcResultStamp | null = null,
): void {
  const existing = db
    .select()
    .from(drcResults)
    .where(eq(drcResults.designId, designId))
    .get();
  const next = {
    designId,
    ranAtRevision: report.revision,
    ranAt: timestamp,
    errorCount: report.summary.errors,
    warningCount: report.summary.warnings,
    infoCount: report.summary.infos,
    violationsJson: JSON.stringify(report.violations),
    optionsJson: JSON.stringify({
      ...options,
      ...(report.evidence ? { evidence: report.evidence } : {}),
    }),
    provenanceJson:
      provenance === null
        ? null
        : JSON.stringify(stampFor(provenance, timestamp, report.revision)),
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp,
  };
  if (existing) {
    db.update(drcResults)
      .set(next)
      .where(eq(drcResults.designId, designId))
      .run();
  } else {
    db.insert(drcResults).values(next).run();
  }
}

/** Explicit fields only: nothing the caller's object carries besides them leaks in. */
function stampFor(
  provenance: DrcResultStamp,
  ranAt: string,
  ranAtRevision: number,
): DrcResultProvenance {
  return {
    v: 1,
    ranAt,
    ranAtRevision,
    contentDigest: provenance.contentDigest,
    optionsDigest: provenance.optionsDigest,
    engineVersion: provenance.engineVersion,
    rawFootprintDigest: provenance.rawFootprintDigest,
  };
}

export function getDrcResultRow(
  db: DbClient,
  designId: string,
): DrcResultRow | null {
  return (
    db
      .select()
      .from(drcResults)
      .where(eq(drcResults.designId, designId))
      .get() ?? null
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStoredAnchor(value: unknown): boolean {
  const anchor = parseDrcAnchor(value);
  return anchor !== null && Object.values(anchor).every(
    (entry: unknown) => typeof entry !== "string" || isNonEmptyString(entry),
  );
}

function hasSafeOptionalFields(row: Record<string, unknown>): boolean {
  if (row.measuredMm !== undefined && !isFiniteNumber(row.measuredMm)) return false;
  if (row.requiredMm !== undefined && !isFiniteNumber(row.requiredMm)) return false;
  if (row.waived !== undefined && typeof row.waived !== "boolean") return false;
  if (row.layer !== undefined && typeof row.layer !== "string") return false;
  if (row.locationMm === undefined) return true;
  if (typeof row.locationMm !== "object" || row.locationMm === null || Array.isArray(row.locationMm)) return false;
  const location = row.locationMm as Record<string, unknown>;
  return isFiniteNumber(location.x) && isFiniteNumber(location.y);
}

function isStoredViolation(value: unknown): value is DrcViolation {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    isNonEmptyString(row.id) &&
    isNonEmptyString(row.code) &&
    isNonEmptyString(row.ruleClass) &&
    typeof row.message === "string" &&
    (row.severity === "error" || row.severity === "warning" || row.severity === "info") &&
    Array.isArray(row.anchors) &&
    row.anchors.every(isStoredAnchor) &&
    hasSafeOptionalFields(row)
  );
}

function storedEvidence(optionsJson: string): DrcRunEvidence | undefined {
  try {
    const options: unknown = JSON.parse(optionsJson);
    if (typeof options !== "object" || options === null || Array.isArray(options)) return undefined;
    return parseDrcRunEvidence((options as Record<string, unknown>).evidence);
  } catch {
    return undefined;
  }
}

function storedViolations(json: string): DrcViolation[] | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed) || !parsed.every(isStoredViolation)) return null;
    return parsed.map((violation) => {
      if (!NON_OVERRIDABLE.has(violation.code) || violation.waived === undefined) return violation;
      const { waived: _waived, ...active } = violation;
      return active;
    });
  } catch {
    // Opening a design must not crash on a corrupt persisted report.
    return null;
  }
}

function reportCounts(violations: readonly DrcViolation[]): {
  summary: DrcReport["summary"];
  countsByCode: DrcReport["countsByCode"];
} {
  const summary = { errors: 0, warnings: 0, infos: 0 };
  const countsByCode: DrcReport["countsByCode"] = {};
  for (const violation of violations) {
    const count = Object.hasOwn(countsByCode, violation.code)
      ? countsByCode[violation.code] ?? 0 : 0;
    Object.defineProperty(countsByCode, violation.code, {
      value: count + 1, enumerable: true, configurable: true, writable: true,
    });
    if (violation.waived) continue;
    if (violation.severity === "error") summary.errors += 1;
    else if (violation.severity === "warning") summary.warnings += 1;
    else summary.infos += 1;
  }
  return { summary, countsByCode };
}

/** Reconstruct counts from validated findings; stored counters are not authority. */
export function getDrcResult(
  db: DbClient,
  designId: string,
): StoredDrcResult | null {
  const row = getDrcResultRow(db, designId);
  if (!row) return null;
  const violations = storedViolations(row.violationsJson);
  if (!violations) return null;
  const { summary, countsByCode } = reportCounts(violations);
  const evidence = storedEvidence(row.optionsJson);
  return {
    report: {
      designId,
      revision: row.ranAtRevision,
      violations,
      summary,
      countsByCode,
      ...(evidence ? { evidence } : {}),
    },
    ranAtRevision: row.ranAtRevision,
    ranAt: row.ranAt,
    provenance: parseProvenance(row),
  };
}

/**
 * The stored result as manufacturing-export evidence (H19 / OPENPCB-67 §3.5).
 * `provenance` is null for a legacy row, an unparsable stamp, or a stamp that
 * does not describe this row — the export gate treats all three as stale.
 */
export interface StoredDrcGateEvidence extends ManufacturingDrcEvidence {
  provenance: DrcResultProvenance | null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const STAMP_STRING_FIELDS = [
  "ranAt",
  "contentDigest",
  "optionsDigest",
  "engineVersion",
  "rawFootprintDigest",
] as const;

export function parseProvenance(row: DrcResultRow): DrcResultProvenance | null {
  if (row.provenanceJson === null) return null;
  const stamp = asRecord(parseJson(row.provenanceJson));
  if (!stamp || stamp.v !== 1) return null;
  if (STAMP_STRING_FIELDS.some((field) => typeof stamp[field] !== "string")) {
    return null;
  }
  if (stamp.ranAt !== row.ranAt || stamp.ranAtRevision !== row.ranAtRevision) {
    return null;
  }
  return stampFor(
    stamp as unknown as DrcResultStamp,
    row.ranAt,
    row.ranAtRevision,
  );
}

const RULE_CLASSES: ReadonlySet<string> = new Set(DRC_RULE_CLASSES);
const SEVERITIES: ReadonlySet<string> = new Set(["error", "warning", "info"]);

function ruleClassesFrom(value: unknown): DrcRuleClass[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is DrcRuleClass =>
      typeof item === "string" && RULE_CLASSES.has(item),
  );
}

function severityOverridesFrom(
  value: unknown,
): ManufacturingDrcEvidence["severityOverrides"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const entry = asRecord(item);
    if (
      !entry ||
      typeof entry.code !== "string" ||
      typeof entry.severity !== "string" ||
      !(SEVERITIES.has(entry.severity) || entry.severity === "ignore") ||
      typeof entry.defaultSeverity !== "string" ||
      !SEVERITIES.has(entry.defaultSeverity)
    ) {
      return [];
    }
    return [
      {
        code: entry.code as DrcRuleCode,
        severity: entry.severity as DrcViolation["severity"] | "ignore",
        defaultSeverity: entry.defaultSeverity as DrcViolation["severity"],
      },
    ];
  });
}

function ruleSeveritiesFrom(
  value: unknown,
): ManufacturingDrcEvidence["ruleSeverities"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const entry = asRecord(item);
    if (
      !entry ||
      typeof entry.ruleId !== "string" ||
      typeof entry.severity !== "string" ||
      !SEVERITIES.has(entry.severity)
    ) {
      return [];
    }
    return [{ ruleId: entry.ruleId, severity: entry.severity as DrcViolation["severity"] }];
  });
}

/**
 * Corrupt violations or options JSON → null (as `getDrcResult`): a row that
 * cannot be read is "not run", never a pass. `severityOverrides` /
 * `ruleSeverities` are display data the run recorded; the gate re-derives the
 * suppressions it judges from its own snapshot, and the stamp's digests bind.
 */
export function getDrcGateEvidence(
  db: DbClient,
  designId: string,
): StoredDrcGateEvidence | null {
  const row = getDrcResultRow(db, designId);
  if (!row) return null;
  // The same validated view the report is served from: a waiver on a
  // non-overridable code does not count, and stored counters are not authority.
  const violations = storedViolations(row.violationsJson);
  const options = asRecord(parseJson(row.optionsJson));
  if (!violations || !options) return null;
  const { summary } = reportCounts(violations);
  let waived = 0;
  let unchecked = 0;
  for (const violation of violations) {
    if (violation.waived === true) waived += 1;
    else if (violation.code.endsWith("_UNCHECKED")) unchecked += 1;
  }
  const provenance = parseProvenance(row);
  return {
    ranAtRevision: row.ranAtRevision,
    ranAt: row.ranAt,
    errors: summary.errors,
    warnings: summary.warnings,
    infos: summary.infos,
    waived,
    unchecked,
    ignoredRuleClasses: ruleClassesFrom(options.ignoredRuleClasses),
    severityOverrides: severityOverridesFrom(options.severityOverrides),
    ruleSeverities: ruleSeveritiesFrom(options.ruleSeverities),
    engineVersion: provenance?.engineVersion ?? "unknown",
    provenance,
  };
}
