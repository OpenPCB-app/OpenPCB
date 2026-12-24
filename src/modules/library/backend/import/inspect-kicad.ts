/**
 * The KiCad text → library form entry point, over `@openpcb/kicad-import`.
 *
 * Every footprint leaves here in the canonical Y-up frame, with slotted and
 * unplated holes intact (`kicad-footprint-canonical.ts`, KF1 §4).
 *
 * Translates the package's `KicadImportValidationError` (extends Error) and the
 * parsers' plain `Error`s into OpenPCB's `ImportValidationError` (extends
 * `ValidationError extends AppError`) so the HTTP error middleware maps them
 * to a 400 problem-details response.
 */
import {
  parseImportBundle as packageParseImportBundle,
  buildInspectResponse as packageBuildInspectResponse,
  KicadImportValidationError,
  type NormalizedImportedSymbol as PackageNormalizedImportedSymbol,
  type NormalizedImportedFootprint as PackageNormalizedImportedFootprint,
  type ParsedImportBundle as PackageParsedImportBundle,
} from "@openpcb/kicad-import";
import { ImportValidationError } from "./import-validation-error";
import { flattenDerivedSymbols } from "./kicad-derived-symbols";
import { canonicalizeImportBundle } from "./kicad-footprint-canonical";
import type { InspectKicadRequest, InspectKicadResponse } from "./types";
import { type SymbolPinRules, validateSymbolPins } from "./validate-symbol";

export { ImportValidationError };

/**
 * The KiCad parsers under the package reject malformed user files with a
 * plain `Error` ("Not a valid KiCad symbol library file", "Unexpected end of
 * input…"). Everything parsed here is the user's file content, so such an error
 * is bad input (400), not a server fault (500). Error subclasses (TypeError,
 * RangeError, …) are programming faults and still surface as 500.
 */
function translatePackageError(error: unknown): never {
  if (
    error instanceof KicadImportValidationError ||
    (error instanceof Error && error.constructor === Error)
  ) {
    throw new ImportValidationError(error.message);
  }
  throw error;
}

/** The request with derived symbols written out, and the ones that couldn't be. */
function withFullSymbols(input: InspectKicadRequest) {
  if (!input.symbolLibrary)
    return { input, missingParents: new Map<string, string>() };
  const { content, missingParents } = flattenDerivedSymbols(
    input.symbolLibrary.content,
  );
  return {
    input: { ...input, symbolLibrary: { ...input.symbolLibrary, content } },
    missingParents,
  };
}

function parseFullBundle(
  input: InspectKicadRequest,
  missingParents: ReadonlyMap<string, string>,
): ParsedImportBundle {
  const bundle = canonicalizeImportBundle(packageParseImportBundle(input));
  const orphans = bundle.normalizedSymbols.flatMap((symbol) => {
    const parent = missingParents.get(symbol.name);
    if (!parent) return [];
    return {
      scope: "symbol" as const,
      itemId: symbol.id,
      itemName: symbol.name,
      code: "symbol_parent_missing",
      message: `"${symbol.name}" is based on "${parent}", which isn't in this file. Import the library that has both.`,
    };
  });
  return {
    ...bundle,
    warnings: [...bundle.warnings, ...orphans],
    symbolBlockers: Object.fromEntries(
      orphans.map((orphan) => [orphan.itemId, orphan.message]),
    ),
  };
}

export function parseImportBundle(
  request: InspectKicadRequest,
): ParsedImportBundle {
  try {
    const { input, missingParents } = withFullSymbols(request);
    return parseFullBundle(input, missingParents);
  } catch (error) {
    translatePackageError(error);
  }
}

/** Refuses a symbol that would be saved incomplete or could never be placed. */
export function validateImportedSymbol(
  bundle: ParsedImportBundle,
  symbol: NormalizedImportedSymbol,
  options?: SymbolPinRules,
): void {
  const blocker = bundle.symbolBlockers[symbol.id];
  if (blocker) throw new ImportValidationError(blocker);
  validateSymbolPins(symbol.name, symbol.pins, options);
}

export function buildInspectResponse(
  request: InspectKicadRequest,
): InspectKicadResponse {
  try {
    const { input, missingParents } = withFullSymbols(request);
    const response = packageBuildInspectResponse(input);
    const bundle = parseFullBundle(input, missingParents);
    const byId = new Map(bundle.normalizedFootprints.map((fp) => [fp.id, fp]));
    return {
      ...response,
      footprints: response.footprints.map((item) => {
        const footprint = byId.get(item.id);
        return footprint
          ? {
              ...item,
              padCount: footprint.padCount,
              warningCount: footprint.warnings.length,
              preview: footprint.preview,
            }
          : item;
      }),
      warnings: bundle.warnings,
    };
  } catch (error) {
    translatePackageError(error);
  }
}

export type NormalizedImportedSymbol = PackageNormalizedImportedSymbol;
export type NormalizedImportedFootprint = PackageNormalizedImportedFootprint;
export type ParsedImportBundle = PackageParsedImportBundle & {
  /** Per footprint id: what makes it unsafe to import (empty when it is fine). */
  footprintBlockers: Record<string, string[]>;
  /** Per symbol id: why it can't be imported. */
  symbolBlockers: Record<string, string>;
};
