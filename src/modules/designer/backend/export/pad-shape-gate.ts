import { AppError } from "../../../../core/contracts/errors";
import type { DesignerPcbProjection } from "../../../../sdks/designer/types";
import { placementPads } from "../../../../shared/pcb-geometry/pad-geometry";

const WRITTEN_SHAPES: ReadonlySet<string> = new Set([
  "circle",
  "rect",
  "oval",
  "roundrect",
]);
const LISTED_PADS = 8;

/**
 * The pads whose copper this board does not hold as it was drawn: the KiCad
 * import replaced the shape by a plain one (`footprint_pad_shape_degraded`), or
 * the shape is one no Gerber aperture is written for.
 */
function wrongPads(pcb: DesignerPcbProjection): string[] {
  const names = pcb.placements.flatMap((placement) => {
    const replaced = (placement.footprint.preview?.warnings ?? [])
      .filter((warning) => warning.code === "footprint_pad_shape_degraded")
      .map((warning) => /^Pad (\S+) shape /.exec(warning.message)?.[1]);
    const unwritten = placementPads(placement)
      .filter((pad) => !WRITTEN_SHAPES.has(pad.shape))
      .map((pad) => pad.number);
    return [...replaced, ...unwritten].map((pad) =>
      pad ? `${placement.reference}.${pad}` : placement.reference,
    );
  });
  return [...new Set(names)].sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true }),
  );
}

/** Missing or wrong copper is scrap, so this applies in every build. */
export function assertPadShapesExportable(pcb: DesignerPcbProjection): void {
  const pads = wrongPads(pcb);
  if (pads.length === 0) return;
  const rest = pads.length - LISTED_PADS;
  const list =
    pads.slice(0, LISTED_PADS).join(", ") +
    (rest > 0 ? ` and ${rest} more` : "");
  throw new AppError(
    `These pads have a shape OpenPCB cannot make, so their copper would be wrong: ${list}. Update these parts from the library. If that does not help, use a footprint with round, rectangular, oval or rounded pads.`,
    422,
    "Unsupported pad shape",
    "https://openpcb.dev/problems/export-unsupported-pad-shape",
    { code: "PAD_SHAPE_UNSUPPORTED", pads },
  );
}
