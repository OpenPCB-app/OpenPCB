/**
 * Deterministic EE unit math for block param calc.
 *
 * Param calc lives HERE (and in the block generators), never in the LLM — the
 * model picks a block + high-level intent; the expander does the reproducible
 * float arithmetic (plan: "param calc lives in the deterministic expander").
 */

import { parseMagnitude } from "../../../../shared/domain/component-value";
import type { IrParamValue } from "./ir";

const UNIT_NAME = { V: "volts", A: "amps" } as const;

/**
 * Read a numeric param. The default stands in only for a param that was not
 * given: one that was given but cannot be read must not turn into another
 * value, so it stops the compile with a message the model can act on.
 */
export function numParam(
  params: Record<string, IrParamValue> | undefined,
  key: string,
  unit: keyof typeof UNIT_NAME,
  fallback: number,
): number {
  const raw = params?.[key];
  if (raw === undefined || raw === null) return fallback;
  const value = typeof raw === "string" ? parseMagnitude(raw, unit) : raw;
  // "10MA" reads as megaamps, which no circuit here carries: it was meant as 10mA.
  const slip = unit === "A" && typeof raw === "string" && Number(value) >= 1e6;
  if (typeof value !== "number" || !Number.isFinite(value) || slip) {
    throw new Error(
      `Cannot read ${key} ${JSON.stringify(raw)}. Give a plain number in ${UNIT_NAME[unit]}.`,
    );
  }
  return value;
}

const E12 = [1.0, 1.2, 1.5, 1.8, 2.2, 2.7, 3.3, 3.9, 4.7, 5.6, 6.8, 8.2];

/**
 * Smallest E12 preferred value ≥ `value`. Ceil (not nearest) because for a
 * current-limiting resistor a higher R keeps current ≤ target — the safe round.
 */
export function ceilE12(value: number): number {
  if (!(value > 0)) return E12[0]!;
  const decade = Math.floor(Math.log10(value));
  const base = 10 ** decade;
  for (const step of E12) {
    const candidate = step * base;
    if (candidate >= value - 1e-9) return roundSig(candidate);
  }
  return roundSig(E12[0]! * base * 10);
}

/** Round to 3 significant figures to avoid float dust (330.00000004 → 330). */
function roundSig(v: number): number {
  if (v === 0) return 0;
  const digits = Math.ceil(Math.log10(Math.abs(v)));
  const factor = 10 ** (3 - digits);
  return Math.round(v * factor) / factor;
}

/** Format an ohm value with an SI prefix: 330 → "330Ω", 4700 → "4.7kΩ". */
export function formatOhms(value: number): string {
  if (value >= 1e6) return `${trim(value / 1e6)}MΩ`;
  if (value >= 1e3) return `${trim(value / 1e3)}kΩ`;
  if (value > 0 && value < 1) return `${trim(value * 1e3)}mΩ`;
  return `${trim(value)}Ω`;
}

/** Format a power or a current: 0.0273 W → "27.3mW", 1.5 A → "1.5A". */
export function formatMilli(value: number, unit: "W" | "A"): string {
  return value < 1 ? `${trim(value * 1e3)}m${unit}` : `${trim(value)}${unit}`;
}

function trim(v: number): string {
  return Number(v.toPrecision(3)).toString();
}
