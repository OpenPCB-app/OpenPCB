import type {
  BomLine,
  BomLineRef,
  BomOverride,
  BomProjection,
  BomRow,
  DesignerPcbProjection,
  DesignerPlacedPart,
  DesignerSchematicProjection,
  PartPropertiesJson,
  PcbPlacedPart,
} from "../../../../../sdks/designer/types";
import {
  normalizeTolerance,
  normalizeValueText,
  parseComponentValue,
  parseMagnitude,
  passiveKindOf,
} from "../../../../../shared/domain/component-value";
import { bomLineCost } from "../../../shared/bom-cost";

const NL = "\r\n";

interface PartContext {
  /** What the BOM prints: the value as typed, with the tolerance it needs. */
  value: string;
  /** Equal only for parts that one line may hold. */
  key: string;
  footprint: string;
  description: string | null;
  refdes: string;
  partId: string | null;
  placementId: string | null;
  pcbLayer: "top" | "bottom" | null;
  manufacturer: string | null;
  manufacturerPartNumber: string | null;
  lcscPartNumber: string | null;
  supplier: string | null;
  unitPrice: number | null;
  currency: string | null;
  dnp: boolean;
  excludeFromBom: boolean;
  excludeFromPosition: boolean;
  assemblySide: "top" | "bottom" | null;
  notes: string | null;
  warnings: string[];
}

type BomBoard = Pick<
  DesignerPcbProjection,
  "designId" | "revision" | "placements"
>;

export function buildBomProjection(
  pcb: BomBoard,
  schematic: DesignerSchematicProjection | null,
  overrides: readonly BomOverride[] = [],
): BomProjection {
  const parts = collectParts(pcb, schematic, overrides).filter(
    (part) => !part.excludeFromBom,
  );
  const rows = aggregateRows(parts);
  const missingRequiredCount = rows.filter(
    (row) => row.warnings.length > 0,
  ).length;
  for (const same of sharedReferences(parts)) {
    const refs = new Set(same.map((part) => part.refdes));
    for (const row of rows) {
      if (row.refs.some(({ refdes }) => refs.has(refdes)))
        row.warnings.push(sharedReferenceText(same));
    }
  }
  const warnings = rows.flatMap((row) => row.warnings);
  const activeRows = rows.filter((row) => !row.dnp);
  const costs = activeRows.map(bomLineCost);
  const currencies = new Set(costs.flatMap((cost) => cost?.currency ?? []));
  const estimatedCost =
    activeRows.length > 0 && currencies.size <= 1
      ? costs.reduce<number | null>(
          (sum, cost) => (sum === null || !cost ? null : sum + cost.amount),
          0,
        )
      : null;
  return {
    designId: pcb.designId,
    revision: Math.max(pcb.revision, schematic?.revision ?? pcb.revision),
    rows,
    summary: {
      lineCount: rows.length,
      partCount: rows.reduce((sum, row) => sum + row.quantity, 0),
      activePartCount: activeRows.reduce((sum, row) => sum + row.quantity, 0),
      dnpPartCount: rows
        .filter((row) => row.dnp)
        .reduce((sum, row) => sum + row.quantity, 0),
      missingRequiredCount,
      estimatedCost,
      currency: currencies.size === 1 ? Array.from(currencies)[0]! : null,
    },
    warnings,
  };
}

export function buildBomRows(
  pcb: DesignerPcbProjection,
  schematic: DesignerSchematicProjection | null,
  overrides: readonly BomOverride[] = [],
): BomLine[] {
  return buildBomProjection(pcb, schematic, overrides).rows;
}

export function buildBomCsv(
  pcb: DesignerPcbProjection,
  schematic: DesignerSchematicProjection | null,
  overrides: readonly BomOverride[] = [],
): string {
  const rows = buildBomRows(pcb, schematic, overrides).filter((row) => !row.dnp);
  const lines = [
    "Comment,Designator,Footprint,LCSC Part #,Manufacturer,MPN,Quantity,DNP,Assembly Side,Unit Price,Currency,Notes",
  ];
  for (const row of rows) {
    lines.push(formatBomCsvRow(row));
  }
  return lines.join(NL) + NL;
}

export function buildBomTsv(rows: readonly BomLine[]): string {
  const lines = [
    [
      "Designators",
      "Qty",
      "Value",
      "Footprint",
      "Manufacturer",
      "MPN",
      "LCSC/JLC",
      "DNP",
      "Assembly Side",
      "Unit Price",
      "Currency",
      "Notes",
    ].join("\t"),
  ];
  for (const row of rows) {
    lines.push(
      [
        row.refdesList,
        String(row.quantity),
        row.value,
        row.footprint,
        row.manufacturer ?? "",
        row.manufacturerPartNumber ?? "",
        row.lcscPartNumber ?? "",
        row.dnp ? "yes" : "no",
        row.assemblySide ?? "",
        row.unitPrice?.toString() ?? "",
        row.currency ?? "",
        row.notes ?? "",
      ]
        .map(tsvField)
        .join("\t"),
    );
  }
  return lines.join(NL) + NL;
}

export function buildJlcBomCsv(rows: readonly BomLine[]): string {
  const lines = ["Comment,Designator,Footprint,LCSC Part #,Quantity"];
  for (const row of rows.filter((candidate) => !candidate.dnp)) {
    lines.push(
      [
        csvField(row.value),
        csvField(row.refdesList),
        csvField(row.footprint),
        csvField(row.lcscPartNumber ?? ""),
        String(row.quantity),
      ].join(","),
    );
  }
  return lines.join(NL) + NL;
}

export function buildKicadBomCsv(rows: readonly BomLine[]): string {
  const lines = [
    "References,Value,Footprint,Quantity,Manufacturer,MPN,LCSC,DNP,Notes",
  ];
  for (const row of rows) {
    lines.push(
      [
        csvField(row.refdesList),
        csvField(row.value),
        csvField(row.footprint),
        String(row.quantity),
        csvField(row.manufacturer ?? ""),
        csvField(row.manufacturerPartNumber ?? ""),
        csvField(row.lcscPartNumber ?? ""),
        row.dnp ? "1" : "0",
        csvField(row.notes ?? ""),
      ].join(","),
    );
  }
  return lines.join(NL) + NL;
}

export function toLegacyBomRows(rows: readonly BomLine[]): BomRow[] {
  return rows.map((row) => ({
    refdesList: row.refdesList,
    value: row.value,
    footprint: row.footprint,
    partNumber: row.lcscPartNumber,
    quantity: row.quantity,
    manufacturer: row.manufacturer,
    manufacturerPartNumber: row.manufacturerPartNumber,
  }));
}

/**
 * Every part with what its properties and overrides make of it. The position
 * file reads this too, so the two files never disagree about a part.
 */
export function collectParts(
  pcb: Pick<DesignerPcbProjection, "placements">,
  schematic: DesignerSchematicProjection | null,
  overrides: readonly BomOverride[],
): PartContext[] {
  const overrideFor = overrideLookup(overrides);
  return pairPartsWithPlacements(pcb, schematic).map(
    ({ refdes, partId, schPart, placement }) =>
      partContext(refdes, schPart, placement, overrideFor(partId, refdes)),
  );
}

/**
 * Parts that an assembly house takes for one: their references are the same,
 * or differ only in letter case, as R1 and r1 do.
 */
export function sharedReferences(
  parts: readonly PartContext[],
): PartContext[][] {
  const byReference = new Map<string, PartContext[]>();
  for (const part of parts) {
    const key = part.refdes.trim().toUpperCase();
    byReference.set(key, [...(byReference.get(key) ?? []), part]);
  }
  return [...byReference.values()].filter((same) => same.length > 1);
}

export function sharedReferenceText(same: readonly PartContext[]): string {
  return `${same.map((part) => part.refdes).join(", ")}: ${same.length} parts have the same reference, and letter case does not tell them apart. Rename all but one`;
}

/**
 * A bound override (`partId`) follows its part across renames and their
 * undo/redo, so it is matched by `partId` ONLY — its refdes may now name another
 * part. An unbound override is matched by reference, and never onto a part that
 * has a bound one.
 */
function overrideLookup(
  overrides: readonly BomOverride[],
): (partId: string, refdes: string) => BomOverride | null {
  const byPartId = new Map<string, BomOverride>();
  const unboundByRef = new Map<string, BomOverride>();
  for (const override of overrides) {
    if (override.partId) byPartId.set(override.partId, override);
    else unboundByRef.set(override.refdes, override);
  }
  return (partId, refdes) =>
    byPartId.get(partId) ?? unboundByRef.get(refdes) ?? null;
}

/**
 * One entry per physical part. A schematic part and its placement are the SAME
 * part when they share the `partId` — never when they share a refdes, which a
 * rename changes on one side first (a stale placement ref would otherwise list
 * the part twice). The schematic reference wins; a placement with no schematic
 * part is listed under its own reference.
 */
function pairPartsWithPlacements(
  pcb: Pick<DesignerPcbProjection, "placements">,
  schematic: DesignerSchematicProjection | null,
): Array<{
  refdes: string;
  partId: string;
  schPart: DesignerPlacedPart | null;
  placement: PcbPlacedPart | null;
}> {
  const placementByPartId = new Map<string, PcbPlacedPart>();
  for (const placement of pcb.placements) {
    placementByPartId.set(placement.partId, placement);
  }
  const schematicParts = schematic?.parts ?? [];
  const schematicPartIds = new Set(schematicParts.map((part) => part.id));
  const paired = schematicParts.map((part) => ({
    refdes: part.reference,
    partId: part.id,
    schPart: part,
    placement: placementByPartId.get(part.id) ?? null,
  }));
  const orphans = pcb.placements
    .filter((placement) => !schematicPartIds.has(placement.partId))
    .map((placement) => ({
      refdes: placement.reference,
      partId: placement.partId,
      schPart: null,
      placement,
    }));
  return [...paired, ...orphans];
}

function partContext(
  refdes: string,
  schPart: DesignerPlacedPart | null,
  placement: PcbPlacedPart | null,
  override: BomOverride | null,
): PartContext {
  const props = schPart?.propertiesJson ?? null;
  const manufacturer = coalesce(
    override?.manufacturer,
    readPropString(props, "manufacturer"),
  );
  const manufacturerPartNumber = coalesce(
    override?.manufacturerPartNumber,
    readPropString(props, "manufacturerPartNumber"),
    readPropString(props, "mpn"),
  );
  const lcscPartNumber = coalesce(
    override?.lcscPartNumber,
    readPropString(props, "lcscPartNumber"),
    readPropString(props, "lcsc"),
    readPropString(props, "jlc"),
  );
  const footprint = placement?.footprint.name ?? schPart?.footprint.name ?? "";
  const dnp = override?.dnp ?? readPropBoolean(props, "dnp") ?? false;
  const { value, valueKey, detail } = readValue(
    refdes,
    schPart,
    schPart?.componentId ?? placement?.componentId ?? "",
  );
  const hasPartNumber = !!(manufacturerPartNumber || lcscPartNumber);
  const warnings: string[] = [];
  if (!footprint) warnings.push(`${refdes}: missing footprint`);
  if (!hasPartNumber) {
    if (!schPart?.value.trim()) {
      warnings.push(
        value
          ? `${refdes}: missing value, listed as ${value}`
          : `${refdes}: missing value`,
      );
    }
    warnings.push(`${refdes}: missing MPN or LCSC/JLC part number`);
  }
  return {
    value,
    key: JSON.stringify([
      valueKey,
      hasPartNumber ? null : detail,
      footprint,
      manufacturerPartNumber,
      lcscPartNumber,
      dnp,
    ]),
    footprint,
    description: readPropString(props, "description"),
    refdes,
    partId: schPart?.id ?? null,
    placementId: placement?.id ?? null,
    pcbLayer: pcbSide(placement),
    manufacturer,
    manufacturerPartNumber,
    lcscPartNumber,
    supplier: override?.supplier ?? readPropString(props, "supplier"),
    unitPrice: override?.unitPrice ?? readPropNumber(props, "unitPrice"),
    currency: override?.currency ?? readPropString(props, "currency"),
    dnp,
    excludeFromBom: readPropBoolean(props, "excludeFromBom") ?? false,
    excludeFromPosition: readPropBoolean(props, "excludeFromPosition") ?? false,
    assemblySide: override?.assemblySide ?? pcbSide(placement) ?? null,
    notes: override?.notes ?? readPropString(props, "notes"),
    warnings,
  };
}

/**
 * The value a part is bought by, and how it compares. Quantities compare as
 * numbers, so 0.1uF and 100nF are one line while another rating is another line.
 * A part without a value is listed under its symbol name: an NMOS and a PNP in
 * the same package would otherwise share a line that names neither.
 */
function readValue(
  refdes: string,
  part: DesignerPlacedPart | null,
  componentId: string,
): {
  value: string;
  valueKey: unknown;
  /** Tells parts apart that have no part number: the tolerance, and the component or symbol where the value doesn't say what the part is. */
  detail: string;
} {
  const typed = part?.value.trim() ?? "";
  const symbolName = part?.symbol.name ?? "";
  if (!typed) return { value: symbolName, valueKey: null, detail: componentId };
  const kind = passiveKindOf(refdes, symbolName);
  const parsed = kind && parseComponentValue(typed, kind);
  const tolerance = normalizeTolerance(
    parsed?.tolerance ??
      readPropString(part?.propertiesJson.valueStructured ?? null, "tolerance") ??
      "",
  );
  return {
    value: parsed?.tolerance ? typed : `${typed} ${tolerance}`.trim(),
    valueKey: parsed
      ? [kind, parsed.baseValue, parsed.rating]
      : normalizeValueText(typed),
    // A bare "100u" can be a coil or a capacitor.
    detail:
      !kind && parseMagnitude(typed, "V") !== null
        ? `${symbolName} ${tolerance}`
        : tolerance,
  };
}

function aggregateRows(parts: readonly PartContext[]): BomLine[] {
  const byKey = new Map<string, PartContext[]>();
  for (const part of parts) {
    const line = byKey.get(part.key);
    if (line) line.push(part);
    else byKey.set(part.key, [part]);
  }

  const rows: BomLine[] = [];
  for (const line of byKey.values()) {
    // The line shows its first reference, which is the part the editor edits.
    line.sort((a, b) => refdesCompare(a.refdes, b.refdes));
    const sides = new Set(line.flatMap((part) => part.assemblySide ?? []));
    const [side = null] = sides;
    const shown = {
      ...line[0]!,
      assemblySide: sides.size > 1 ? ("mixed" as const) : side,
    };
    const refs = line.map((part): BomLineRef => {
      const differs = differingFields(part, shown);
      return {
        refdes: part.refdes,
        partId: part.partId,
        placementId: part.placementId,
        pcbLayer: part.pcbLayer,
        dnp: part.dnp,
        ...(differs && { differs }),
      };
    });
    rows.push({
      id: refs.map((ref) => ref.refdes).join("_"),
      refs,
      refdesList: refs.map((ref) => ref.refdes).join(","),
      value: shown.value,
      footprint: shown.footprint,
      // Parts of a line may disagree on the description; the first one wins.
      description: line.find((part) => part.description)?.description ?? null,
      quantity: refs.length,
      manufacturer: shown.manufacturer,
      manufacturerPartNumber: shown.manufacturerPartNumber,
      lcscPartNumber: shown.lcscPartNumber,
      supplier: shown.supplier,
      unitPrice: shown.unitPrice,
      currency: shown.currency,
      dnp: shown.dnp,
      assemblySide: shown.assemblySide,
      notes: shown.notes,
      warnings: line.flatMap((part) => part.warnings),
    });
  }
  rows.sort((a, b) => refdesCompare(a.refs[0]?.refdes ?? "", b.refs[0]?.refdes ?? ""));
  return rows;
}

/** Fields that parts of one line may disagree on; the others are part of the line's key. */
const PER_PART_FIELDS = [
  "manufacturer",
  "supplier",
  "unitPrice",
  "currency",
  "assemblySide",
  "notes",
] as const;

function differingFields(
  part: PartContext,
  shown: Pick<BomLine, (typeof PER_PART_FIELDS)[number]>,
): BomLineRef["differs"] {
  const names = PER_PART_FIELDS.filter((name) => part[name] !== shown[name]);
  return names.length > 0
    ? Object.fromEntries(names.map((name) => [name, part[name]]))
    : undefined;
}

function formatBomCsvRow(row: BomLine): string {
  return [
    csvField(row.value),
    csvField(row.refdesList),
    csvField(row.footprint),
    csvField(row.lcscPartNumber ?? ""),
    csvField(row.manufacturer ?? ""),
    csvField(row.manufacturerPartNumber ?? ""),
    String(row.quantity),
    row.dnp ? "yes" : "no",
    row.assemblySide ?? "",
    row.unitPrice?.toString() ?? "",
    row.currency ?? "",
    csvField(row.notes ?? ""),
  ].join(",");
}

function pcbSide(placement: PcbPlacedPart | null): "top" | "bottom" | null {
  if (!placement) return null;
  return placement.layer === "B.Cu" ? "bottom" : "top";
}

function coalesce(...values: Array<string | null | undefined>): string | null {
  return values.find((value) => typeof value === "string" && value.length > 0) ?? null;
}

function csvField(s: string): string {
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function tsvField(s: string): string {
  return s.replace(/[\t\r\n]+/g, " ").trim();
}

function readPropString(
  props: PartPropertiesJson | null,
  key: string,
): string | null {
  if (!props) return null;
  const raw = props[key];
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function readPropNumber(
  props: PartPropertiesJson | null,
  key: string,
): number | null {
  if (!props) return null;
  const raw = props[key];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function readPropBoolean(
  props: PartPropertiesJson | null,
  key: string,
): boolean | null {
  if (!props) return null;
  const raw = props[key];
  return typeof raw === "boolean" ? raw : null;
}

function refdesCompare(a: string, b: string): number {
  const ra = splitRefdes(a);
  const rb = splitRefdes(b);
  return (
    ra.prefix.localeCompare(rb.prefix, "en", { sensitivity: "base" }) ||
    ra.number - rb.number ||
    a.localeCompare(b, "en")
  );
}

function splitRefdes(ref: string): { prefix: string; number: number } {
  const m = /^([A-Za-z]+)(\d+)$/.exec(ref);
  if (!m) return { prefix: ref, number: 0 };
  return { prefix: m[1]!, number: Number.parseInt(m[2]!, 10) };
}
