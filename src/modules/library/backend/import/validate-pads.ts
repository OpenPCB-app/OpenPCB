/**
 * Shim around `@openpcb/kicad-import` validate-pads helpers. Translates the
 * package's `KicadImportValidationError` into OpenPCB's `ImportValidationError`
 * so HTTP responses keep their 400 problem-details semantics.
 */
import {
  validateFootprintPads as packageValidateFootprintPads,
  validateSymbolPinsCoverFootprintPads as packageValidateSymbolPinsCoverFootprintPads,
  KicadImportValidationError,
  type FootprintWithPads,
  type PadValidationOptions,
  type SymbolPinsLike,
} from "@openpcb/kicad-import";
import type { SymbolRenderSource } from "@openpcb/rendering-core";
import { ImportValidationError } from "./import-validation-error";

export type { FootprintWithPads, PadValidationOptions, SymbolPinsLike };

function translate(error: unknown): never {
  if (error instanceof KicadImportValidationError) {
    throw new ImportValidationError(error.message);
  }
  throw error;
}

export function validateFootprintPads(
  footprint: FootprintWithPads,
  options: PadValidationOptions = {},
): void {
  try {
    packageValidateFootprintPads(footprint, options);
  } catch (error) {
    translate(error);
  }
}

export function validateSymbolPinsCoverFootprintPads(
  symbol: SymbolPinsLike | SymbolRenderSource,
  footprint: FootprintWithPads,
): void {
  try {
    packageValidateSymbolPinsCoverFootprintPads(symbol, footprint);
  } catch (error) {
    translate(error);
  }
}

interface PadSize {
  readonly number: string;
  readonly widthMm: number;
  readonly heightMm: number;
  readonly drillDiameterMm?: number;
}

/** Refuses a drawn pad that has no size, or whose hole leaves no copper around it. */
export function validateDrawnPads(pads: readonly PadSize[]): void {
  pads.forEach((pad, index) => {
    const label = pad.number.trim() ? `Pad ${pad.number}` : `Pad #${index + 1}`;
    if (!(pad.widthMm > 0 && pad.heightMm > 0))
      throw new ImportValidationError(
        `${label} needs a width and height above zero.`,
      );
    const drill = pad.drillDiameterMm ?? 0;
    if (drill > 0 && drill >= Math.min(pad.widthMm, pad.heightMm))
      throw new ImportValidationError(
        `${label} is ${Math.min(pad.widthMm, pad.heightMm)} mm wide, but its hole is ${drill} mm. Make the pad larger than its hole.`,
      );
  });
}
