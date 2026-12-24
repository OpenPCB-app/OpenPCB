/**
 * A part's own position for its printed reference name.
 *
 * The footprint, and with it the place of the name, belongs to the library and is shared by every part that
 * uses it. `PcbPlacedPart.referenceText` moves, turns, resizes or hides the name of one part. The projection
 * applies it to that part's copy of the footprint, so canvas, 3D view, DRC, pictures and Gerber all read the
 * same label and need no rule of their own.
 */
import type { PcbPlacedPart, PcbReferenceText } from "../../../sdks/designer";
import type { FootprintRenderModel, PreviewLabel } from "../types";
import { isRefdesLabel } from "./footprint-labels";

/** KiCad's default, for footprints that print no name of their own. */
const DEFAULT_HEIGHT_MM = 1;
const SILK = /^[FB]\.(?:SilkS|Silkscreen)$/;

/** The name on the silkscreen; a second one on a fabrication layer is no business of this module. */
export function printedReference(model: FootprintRenderModel | null | undefined): PreviewLabel | undefined {
  const printed = (model?.labels ?? []).filter((label) => SILK.test(label.layer ?? "") && isRefdesLabel(label));
  return printed.find((label) => label.role === "reference") ?? printed[0];
}

/** The placement with `referenceText` applied to its footprint. Without one, the same object. */
export function withReferenceText(placement: PcbPlacedPart): PcbPlacedPart {
  const { footprint, referenceText } = placement;
  const { preview } = footprint;
  if (!referenceText || !preview) return placement;
  const printed = printedReference(preview);
  const label: PreviewLabel = {
    ...(printed ?? { id: "reference", text: "REF**", role: "reference", layer: "F.SilkS", fontSizeMm: DEFAULT_HEIGHT_MM }),
    at: referenceText.atMm,
    rotationDeg: referenceText.rotationDeg,
    ...(referenceText.heightMm === undefined ? {} : { fontSizeMm: referenceText.heightMm }),
    anchorX: "center",
    anchorY: "middle",
  };
  const others = preview.labels.filter((item) => item !== printed);
  return { ...placement, footprint: { ...footprint, preview: { ...preview, labels: referenceText.hidden ? others : [...others, label] } } };
}

/** What `referenceText` must say to leave the name exactly where it is printed now. */
export function currentReferenceText(placement: PcbPlacedPart): PcbReferenceText | null {
  const { referenceText } = placement;
  if (referenceText) return referenceText;
  const printed = printedReference(placement.footprint.preview);
  return printed ? { atMm: printed.at, rotationDeg: printed.rotationDeg } : null;
}
