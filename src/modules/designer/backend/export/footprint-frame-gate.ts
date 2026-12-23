import { AppError } from "../../../../core/contracts/errors";

/** Placed footprints that may be mirrored on the board (KF1 §6), by reference. */
export interface FootprintFrameReport {
  /** The whole board was imported mirrored; refreshing parts can't fix it. */
  mirroredKicadImport: boolean;
  mirrored: string[];
  unproven: string[];
}

const LISTED_REFERENCES = 8;

function list(references: readonly string[]): string {
  const shown = references.slice(0, LISTED_REFERENCES).join(", ");
  const rest = references.length - LISTED_REFERENCES;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

function reason(report: FootprintFrameReport): string | null {
  if (report.mirroredKicadImport)
    return "This board was imported from KiCad by an older version, which mirrored it. Import the KiCad project again.";
  if (report.mirrored.length > 0)
    return `These footprints are mirrored, so the parts would not fit: ${list(report.mirrored)}. Update them from the library, then check their traces.`;
  if (report.unproven.length > 0)
    return `These footprints may be mirrored: ${list(report.unproven)}. Import them again from KiCad, then update the parts.`;
  return null;
}

/** A mirrored land pattern is scrap, so this applies in every build. */
export function assertFootprintFramesExportable(
  report: FootprintFrameReport,
): void {
  const message = reason(report);
  if (!message) return;
  throw new AppError(
    message,
    422,
    "Mirrored footprints",
    "https://openpcb.dev/problems/footprint-frame-unqualified",
    { code: "FOOTPRINT_FRAME_UNQUALIFIED", ...report },
  );
}
