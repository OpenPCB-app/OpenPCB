import type { PcbOverlayLayer, PcbOverlayText } from "../../../../sdks/designer";

/**
 * Board data is stored as seen from the top, through the board. Text on a back
 * layer must therefore be stored mirrored, or it reads backwards when the
 * finished board is turned over (KiCad does the same: `m_Mirrored =
 * IsBackLayer(layer)` when a text is created).
 */
export function overlayTextMirrorFor(layer: PcbOverlayLayer): boolean {
  return layer.startsWith("B.");
}

export function overlayTextReadsBackwards(
  text: Pick<PcbOverlayText, "layer" | "mirror">,
): boolean {
  return text.mirror !== overlayTextMirrorFor(text.layer);
}
