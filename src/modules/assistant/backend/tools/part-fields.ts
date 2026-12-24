/** Spellings agents and other EDA tools use, by the name the BOM reads. Letters and digits only, lower case. */
const FIELD_NAMES: Record<string, string> = {
  manufacturer: "manufacturer", mfr: "manufacturer", mfg: "manufacturer", brand: "manufacturer",
  manufacturerpartnumber: "manufacturerPartNumber", mpn: "manufacturerPartNumber", mfrpartnumber: "manufacturerPartNumber", mfgpartnumber: "manufacturerPartNumber", partnumber: "manufacturerPartNumber",
  lcscpartnumber: "lcscPartNumber", lcsc: "lcscPartNumber", lcscpart: "lcscPartNumber", jlc: "lcscPartNumber", jlcpcb: "lcscPartNumber", jlcpcbpart: "lcscPartNumber", jlcpartnumber: "lcscPartNumber",
  supplier: "supplier", distributor: "supplier",
  unitprice: "unitPrice", price: "unitPrice", currency: "currency",
  dnp: "dnp", donotpopulate: "dnp", donotplace: "dnp", donotfit: "dnp",
  excludefrombom: "excludeFromBom", excludefromposition: "excludeFromPosition", excludefromposfiles: "excludeFromPosition",
  description: "description", notes: "notes", note: "notes",
};
/** Older names that the BOM still reads when the present one is empty; left in place they would come back. */
const OLD_NAMES: Record<string, readonly string[]> = { manufacturerPartNumber: ["mpn"], lcscPartNumber: ["lcsc", "jlc"] };
const YES = new Set(["true", "yes", "y", "1", "dnp"]);
const NO = new Set(["false", "no", "n", "0", ""]);

/**
 * Part properties as an agent wrote them, as a change the BOM understands: known fields under the name
 * and type it reads, others as they are. An empty text or null removes a field.
 */
export function partFieldPatch(fields: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [given, value] of Object.entries(fields)) {
    const name = FIELD_NAMES[given.toLowerCase().replace(/[^a-z0-9]/g, "")] ?? given;
    patch[name] = fieldValue(name, value);
    for (const old of OLD_NAMES[name] ?? []) patch[old] = null;
  }
  return patch;
}

function fieldValue(name: string, value: unknown): unknown {
  const text = typeof value === "string" ? value.trim() : value;
  if (name === "dnp" || name.startsWith("excludeFrom")) {
    const word = String(text ?? "").toLowerCase();
    return YES.has(word) ? true : NO.has(word) ? null : text;
  }
  if (text === "" || text === undefined) return null;
  if (name === "unitPrice" && typeof text === "string" && Number.isFinite(Number(text))) return Number(text);
  return text;
}
