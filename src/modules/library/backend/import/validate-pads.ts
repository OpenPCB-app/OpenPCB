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
import { footprintPadRingMm } from "../../../../shared/pcb-geometry/footprint-pads";
import { GEOM_EPS_MM } from "../../../../shared/pcb-geometry/tolerance";
import { padDrillFields } from "../../../../shared/rendering/pcb/pcb-drills";
import type { FootprintRenderSourcePad } from "../../../../shared/rendering/types";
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

/** A non-plated hole: it belongs to no pin and has no number. */
export function isBareHole(pad: FootprintRenderSourcePad): boolean {
  return pad.number.trim() === "" && !padDrillFields(pad).plated;
}

/** Refuses a drawn pad that has no size, or whose hole or slot leaves no copper around it. */
export function validateDrawnPads(
  pads: readonly FootprintRenderSourcePad[],
): void {
  pads.forEach((pad, index) => {
    const label = pad.number.trim() ? `Pad ${pad.number}` : `Pad #${index + 1}`;
    if (!(pad.widthMm > 0 && pad.heightMm > 0))
      throw new ImportValidationError(
        `${label} needs a width and height above zero.`,
      );
    const ring = footprintPadRingMm(pad);
    if (ring === null || ring > GEOM_EPS_MM) return;
    const slot = padDrillFields(pad).drillSlotMm;
    if (slot)
      throw new ImportValidationError(
        `${label} is ${pad.widthMm} x ${pad.heightMm} mm, but its slot is ${slot.widthMm} x ${slot.heightMm} mm. Make the pad larger than its slot on every side.`,
      );
    throw new ImportValidationError(
      `${label} is ${Math.min(pad.widthMm, pad.heightMm)} mm wide, but its hole is ${pad.drillDiameterMm} mm. Make the pad larger than its hole.`,
    );
  });
}
