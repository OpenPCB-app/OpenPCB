/**
 * K→C transform version of the KiCad intake (H13 §3.2.4, KF1).
 *
 * Read the producer's optional `KICAD_FOOTPRINT_TRANSFORM_VERSION` directly.
 * The 0.2.0 importer preserves slots and courtyards but still emits Y-down
 * coordinates. A package version alone cannot establish the preview frame.
 */
import * as kicadImport from "@openpcb/kicad-import";
import type { FootprintFrameProvenance } from "../../../../sdks/library/types";
import {
  QUALIFIED_KICAD_TRANSFORM_VERSIONS,
  parseFootprintFrame,
} from "../../../../shared/pcb-geometry/footprint-frame";

/** The K→C transform version of the installed package, or null when it has none. */
export function installedKicadTransformVersion(): number | null {
  const v = (kicadImport as unknown as Record<string, unknown>)[
    "KICAD_FOOTPRINT_TRANSFORM_VERSION"
  ];
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null;
}

/** The transform version this repository's own conversion implements (KF1 §2). */
export const KICAD_INTAKE_TRANSFORM_VERSION = 1;

/**
 * The K→C transform version of a freshly parsed footprint: the package's own when
 * it converts, else the one `kicad-footprint-canonical.ts` applies.
 */
export function kicadIntakeTransformVersion(): number {
  return installedKicadTransformVersion() ?? KICAD_INTAKE_TRANSFORM_VERSION;
}

/** Reads the producer stamp from a server-built preview (never from a client payload). */
export function readPreviewFrame(
  preview: unknown,
): FootprintFrameProvenance | null {
  if (typeof preview !== "object" || preview === null) return null;
  return parseFootprintFrame((preview as { frame?: unknown }).frame);
}

/** `{ frame }` for a row's `provenance`, from the stamp on a server-built preview. */
export function frameProvenance(preview: unknown): {
  frame?: FootprintFrameProvenance;
} {
  const frame = readPreviewFrame(preview);
  return frame ? { frame } : {};
}

export function isKicadConversionQualified(): boolean {
  return QUALIFIED_KICAD_TRANSFORM_VERSIONS.includes(
    kicadIntakeTransformVersion(),
  );
}
