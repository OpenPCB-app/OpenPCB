import { threePointArcChords } from "../../pcb-geometry/arc-chords";
import type { PreviewGraphic } from "../../rendering";

/**
 * `@openpcb/r3f-eda-canvas` up to 0.1.4 draws every arc whose start has a
 * smaller angle than its end on the other side of its circle
 * (`arcFromThreePoints`, and `arcCenterFrom3Points` in `rendering-core` for the
 * bounds). Until a fixed version is pinned, arcs go to it as the lines they are
 * drawn with. Everything that draws a render model has to come through the
 * wrappers beside this file.
 */
export function arcAsLines(graphic: PreviewGraphic): PreviewGraphic {
  if (graphic.kind !== "arc3") return graphic;
  const { start, mid, end, layer, strokeWidthMm } = graphic;
  return {
    kind: "polyline",
    points: [start, ...threePointArcChords(start, mid, end)],
    closed: false,
    fill: "none",
    strokeWidthMm,
    layer,
  };
}

/** The model itself when it has no arc, so that memoised layers keep it. */
export function withArcsAsLines<
  Model extends { readonly graphics: readonly PreviewGraphic[] },
>(model: Model): Model {
  return model.graphics.some(({ kind }) => kind === "arc3")
    ? { ...model, graphics: model.graphics.map(arcAsLines) }
    : model;
}
