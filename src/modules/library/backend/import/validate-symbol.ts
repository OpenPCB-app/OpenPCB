import { ImportValidationError } from "./import-validation-error";

export interface SymbolPinRef {
  readonly number: string | null;
  readonly name: string;
  readonly unit?: number;
}

export interface SymbolPinRules {
  /** For a part of an imported project: a mounting hole or a logo has no pins. */
  readonly allowPinless?: boolean;
}

/**
 * What a symbol needs before it is saved: at least one pin, and one pin per
 * number in each unit. A second pin with the same number can't be told apart
 * from the first in the netlist, and the part can't be placed.
 */
export function validateSymbolPins(
  symbolName: string,
  pins: readonly SymbolPinRef[],
  { allowPinless = false }: SymbolPinRules = {},
): void {
  if (pins.length === 0 && !allowPinless) {
    throw new ImportValidationError(
      `Symbol "${symbolName}" has no pins, so nothing could be connected to it.`,
    );
  }
  const seen = new Map<string, SymbolPinRef>();
  for (const pin of pins) {
    const number = pin.number?.trim();
    if (!number) continue;
    const key = `${pin.unit ?? 1}:${number}`;
    const first = seen.get(key);
    if (first) {
      throw new ImportValidationError(
        `Pins ${first.name || number} and ${pin.name || number} both use number ${number}. Give each pin its own number.`,
      );
    }
    seen.set(key, pin);
  }
}
