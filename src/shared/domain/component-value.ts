/**
 * The one reading of values such as "4.7k", "100nF 50V" or "2R2", shared by the
 * part inspector, the BOM and the assistant's circuit compiler.
 *
 * Prefixes are case-sensitive, as in SI: `m` is milli and `M` is mega, so 5mΩ
 * and 5MΩ can never be taken for each other. `Meg` is the SPICE spelling of
 * mega. RKM codes (IEC 60062) put the letter where the decimal point is: 4k7,
 * 2R2, 4n7, R047. Text that does not read completely gives `null`; callers then
 * keep it as typed, because a value may be any text.
 */

export type PassiveKind = "resistor" | "capacitor" | "inductor";
type Unit = "Ω" | "F" | "H" | "V" | "A";

/** Unit per kind, and the prefixes such parts exist in: nobody means 10kF or 10nΩ. */
const PASSIVE: Record<PassiveKind, { unit: Unit; prefixes: string }> = {
  resistor: { unit: "Ω", prefixes: "umkMG" },
  capacitor: { unit: "F", prefixes: "pnum" },
  inductor: { unit: "H", prefixes: "pnum" },
};

const PASSIVE_BY_PREFIX: Record<string, PassiveKind> = {
  R: "resistor",
  C: "capacitor",
  L: "inductor",
};

const EXPONENT: Record<string, number> = {
  p: -12,
  n: -9,
  u: -6,
  m: -3,
  "": 0,
  k: 3,
  M: 6,
  G: 9,
};

/** Lower-cased spellings with one meaning only; a lone `m` or `M` is not among them. */
const PREFIX_SPELLING: Record<string, string> = {
  p: "p",
  n: "n",
  u: "u",
  µ: "u",
  k: "k",
  meg: "M",
};

const UNIT_WORDS: Record<string, Unit> = {
  r: "Ω",
  ω: "Ω",
  ohm: "Ω",
  ohms: "Ω",
  f: "F",
  h: "H",
  v: "V",
  vdc: "V",
  a: "A",
};

/** Case-insensitive letters inside a case-sensitive pattern. */
const anyCase = (pattern: string): string =>
  pattern.replace(
    /[A-Za-z]/g,
    (letter) => `[${letter.toUpperCase()}${letter.toLowerCase()}]`,
  );

const NUMBER = String.raw`[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)`;
const UNIT = String.raw`\s*(?:${anyCase("ohms?")}|Ω)|${anyCase("R|F|H|VDC|V|A")}`;
/** Text after a value must be set apart from it: "10kB" is not 10k. */
const END = String.raw`(?=$|[\s/,;(±])`;
const PLAIN = new RegExp(
  String.raw`^(?<number>${NUMBER})\s*(?<prefix>[pnuµmkKMG]|${anyCase("meg")})?(?<unit>${UNIT})?${END}`,
);
/** P, N and U are no SI prefixes, so they count only with a unit behind them: 10UF. */
const UPPER_CASE = new RegExp(
  String.raw`^(?<number>${NUMBER})\s*(?<prefix>[PNU])(?<unit>[FHAV])${END}`,
);
const RKM = new RegExp(
  String.raw`^(?<whole>\d*)(?<letter>[pnuµmkKMGRrVvAFH])(?<fraction>\d+)(?<unit>${UNIT})?${END}`,
);
/** "1,000" is one thousand to some and one to others. */
const AMBIGUOUS_THOUSANDS = /^[+-]?[1-9]\d{0,2},\d{3}$/;
const TOLERANCE = /(?:^|[\s/,;(])((?:±|\+\/-)?\s*\d+(?:[.,]\d+)?\s*%)/;

interface Quantity {
  /** The number as typed, a decimal point for RKM codes. */
  number: string;
  prefix: string;
  unit: Unit | null;
  /** In the base unit. Equal quantities give the same number however they are written. */
  baseValue: number;
  rkm: boolean;
  /** What follows the quantity, untouched. */
  rest: string;
}

/** One spelling for the characters that exist twice in Unicode (µ, Ω). */
function normalizeSigns(text: string): string {
  return text.replace(/μ/g, "µ").replace(/\u2126/g, "Ω");
}

function parseQuantity(raw: string): Quantity | null {
  const text = normalizeSigns(raw.trim());
  const rkm = RKM.exec(text);
  if (rkm) {
    const { whole, letter, fraction, unit } = rkm.groups!;
    // The letter in the middle is a prefix (4k7) or the unit itself (2R2).
    const letterUnit = UNIT_WORDS[letter!.toLowerCase()] ?? null;
    // Only R may lead (R047): any other leading letter starts a name.
    if (whole === "" && letter!.toUpperCase() !== "R") return null;
    if (letterUnit && unit && unitOf(unit) !== letterUnit) return null;
    return {
      ...quantity(`${whole || "0"}.${fraction}`, letterUnit ? "" : letter!),
      unit: letterUnit ?? unitOf(unit),
      rkm: true,
      rest: text.slice(rkm[0].length),
    };
  }
  const plain = PLAIN.exec(text) ?? UPPER_CASE.exec(text);
  if (!plain) return null;
  const { number, prefix, unit } = plain.groups!;
  if (AMBIGUOUS_THOUSANDS.test(number!)) return null;
  return {
    ...quantity(number!, prefix ?? ""),
    unit: unitOf(unit),
    rkm: false,
    rest: text.slice(plain[0].length),
  };
}

function unitOf(text: string | undefined): Unit | null {
  return text ? UNIT_WORDS[text.trim().toLowerCase()]! : null;
}

function quantity(
  number: string,
  prefixText: string,
): Pick<Quantity, "number" | "prefix" | "baseValue"> {
  const prefix = PREFIX_SPELLING[prefixText.toLowerCase()] ?? prefixText;
  // Number() of the decimal text rounds once, so 0.1u and 100n are the same number.
  const baseValue = Number(`${number.replace(",", ".")}e${EXPONENT[prefix]!}`);
  return { number, prefix, baseValue };
}

/** A bare quantity in the base unit of `unit`, for calculations. */
export function parseMagnitude(raw: string, unit: "V" | "A"): number | null {
  const parsed = parseQuantity(raw);
  if (!parsed || parsed.rest !== "") return null;
  return parsed.unit === null || parsed.unit === unit ? parsed.baseValue : null;
}

export interface ComponentValue {
  /** The typed text; a missing unit is added when nothing but a tolerance follows. */
  text: string;
  /** The part of `text` that is the number with its unit. */
  quantityText: string;
  amount: number;
  /** Prefix and unit in one spelling: "mΩ", "uF". */
  unit: string;
  baseValue: number;
  /** As typed, e.g. "1%" from "10k 1%". */
  tolerance: string | null;
  /** Everything else that was typed, e.g. "50V X7R". */
  rating: string;
}

export function parseComponentValue(
  raw: string,
  kind: PassiveKind,
): ComponentValue | null {
  const text = raw.trim();
  const parsed = parseQuantity(text);
  const { unit, prefixes } = PASSIVE[kind];
  if (!parsed || parsed.number.startsWith("-")) return null;
  if (parsed.unit !== null && parsed.unit !== unit) return null;
  if (!prefixes.includes(parsed.prefix)) return null;
  const tolerance = TOLERANCE.exec(parsed.rest)?.[1]?.trim() ?? null;
  const rating = (tolerance ? parsed.rest.replace(tolerance, " ") : parsed.rest)
    .split(/[\s/,;()]+/)
    .filter(Boolean)
    .join(" ");
  const bareNumber = parsed.prefix === "" && parsed.unit === null;
  // A plain "100" is a resistance; on a capacitor nobody means 100 F.
  if (bareNumber && (rating !== "" || kind !== "resistor")) return null;
  const complete = parsed.unit !== null || parsed.rkm || rating !== "";
  const restAt = text.length - parsed.rest.length;
  const quantityText = complete
    ? text.slice(0, restAt)
    : `${parsed.number}${parsed.prefix}${unit}`;
  return {
    text: quantityText + text.slice(restAt),
    quantityText,
    amount: Number(parsed.number.replace(",", ".")),
    unit: `${parsed.prefix}${unit}`,
    baseValue: parsed.baseValue,
    tolerance,
    rating,
  };
}

/**
 * What a part's value measures, or null for parts whose value is a name. The
 * whole letter run of the reference counts: RV1, RN1, CN1 and CR1 are neither
 * resistors nor capacitors.
 */
export function passiveKindOf(
  reference: string,
  symbolName: string,
): PassiveKind | null {
  const prefix = /^[A-Za-z]+/.exec(reference)?.[0].toUpperCase() ?? "";
  return (
    PASSIVE_BY_PREFIX[prefix] ??
    Object.values(PASSIVE_BY_PREFIX).find(
      (kind) => kind === symbolName.toLowerCase(),
    ) ??
    null
  );
}

/** One spelling for a tolerance: "±1 %", "1.0%" and "1" are "1%". Other text is kept. */
export function normalizeTolerance(raw: string): string {
  const match = /^(?:±|\+\/-)?\s*(\d+(?:[.,]\d+)?)\s*%?$/.exec(raw.trim());
  return match ? `${Number(match[1]!.replace(",", "."))}%` : raw.trim();
}

/** Text key for values that are names, not quantities: only signs and spacing are evened out. */
export function normalizeValueText(raw: string): string {
  return normalizeSigns(raw).replace(/µ/g, "u").trim().replace(/\s+/g, " ");
}
