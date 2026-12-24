import type { BomProjection } from "../../../../../sdks/designer";

type Fields = Record<string, unknown>;

/** The BOM without ids and empty fields, so that the lines of a whole board fit into one answer. */
export function bomSummary(bom: BomProjection): { data: Fields; warnings: string[] } {
  const { summary } = bom;
  const lines = bom.rows.map((row) => {
    const differs = row.refs.filter((ref) => ref.differs).map((ref) => ({ ref: ref.refdes, ...ref.differs }));
    return given({ refs: row.refs.map((ref) => ref.refdes).join(" "), quantity: row.quantity, value: row.value, footprint: row.footprint,
      manufacturer: row.manufacturer, mpn: row.manufacturerPartNumber, lcsc: row.lcscPartNumber, supplier: row.supplier,
      unit_price: row.unitPrice, currency: row.currency, dnp: row.dnp || null, side: row.assemblySide, notes: row.notes,
      description: row.manufacturerPartNumber || row.lcscPartNumber ? null : row.description,
      // Parts of one line that say something else in these fields than the line does.
      but: differs.length ? differs : null });
  });
  return { warnings: byMessage(bom.warnings), data: { design_revision: bom.revision, lines,
    totals: given({ lines: summary.lineCount, parts: summary.partCount, dnp_parts: summary.dnpPartCount || null, lines_without_needed_data: summary.missingRequiredCount || null,
      estimated_cost: summary.estimatedCost, currency: summary.currency }) } };
}

const given = (fields: Fields): Fields => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null && value !== undefined && value !== ""));

/** "R1: missing value", "R2: missing value" as one line. */
function byMessage(warnings: readonly string[]): string[] {
  const refs = new Map<string, string[]>();
  for (const warning of warnings) {
    const [, ref = "", message = warning] = /^(\S+): (.*)$/.exec(warning) ?? [];
    refs.set(message, [...(refs.get(message) ?? []), ref]);
  }
  return [...refs].map(([message, owners]) => owners[0] ? `${owners.join(", ")}: ${message}` : message);
}
