import { graphicStrokeSegments as packageSegments } from "@openpcb/r3f-eda-canvas/preview/geometry";
import type { PreviewGraphic } from "../../../rendering";
import { arcAsLines } from "../arcs-as-lines";

/** The lines a graphic is drawn with; arcs on their own side, see `arcs-as-lines.ts`. */
export function graphicStrokeSegments(graphic: PreviewGraphic) {
  return packageSegments(arcAsLines(graphic));
}
