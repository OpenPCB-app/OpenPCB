/**
 * What a KiCad footprint says about its own mask and stencil openings. A pad
 * imported from KiCad lists its layers: one without `*.Mask` stays covered, one
 * without `*.Paste` gets no solder, and a thermal pad's stencil is a set of
 * small windows that are no copper. Drawn and generated footprints list no
 * layers and keep the default: every pad opens the mask, every SMD pad is pasted.
 */
import type { PcbPlacedPart, PcbPointMm } from "../../../../sdks/designer";
import { padItemKey } from "../../../pcb-connectivity";
import type { PadCopperShape } from "../../../pcb-geometry/pad-annular";
import { padCopperShape, placementPads } from "../../../pcb-geometry/pad-geometry";
import type { MaskFace } from "./mask-artwork";

/** Local KiCad overrides. The paste ratio adds a fraction of each full
 * pad dimension per side, independently of the absolute margin. */
export interface OpeningMargins {
  readonly solderMaskExpansionMm?: number;
  readonly solderPasteExpansionMm?: number;
  readonly solderPasteRatio?: number;
}

/** A stencil window with no copper of its own (thermal-pad segmentation). */
export interface FootprintPasteAperture extends OpeningMargins {
  readonly shape: "circle" | "rect" | "oval" | "roundrect";
  readonly centerMm: PcbPointMm;
  readonly widthMm: number;
  readonly heightMm: number;
  readonly rotationDeg: number;
  readonly roundrectRatio?: number;
  readonly layer: "F.Paste" | "B.Paste";
}

const FACES: readonly MaskFace[] = ["top", "bottom"];

/** The footprint-side letter that ends up on `face`; a part on the back swaps them. */
function sideOn(placement: PcbPlacedPart, face: MaskFace): "F" | "B" {
  return (placement.layer === "B.Cu") === (face === "top") ? "B" : "F";
}

export function padOpeningKey(face: MaskFace, padKey: string): string {
  return `${face}|${padKey}`;
}

/** Key by pad occurrence, since several lands may share a number. */
export function padOpenings(
  placements: readonly PcbPlacedPart[],
  opening: "Mask" | "Paste",
) {
  const margins = new Map<string, OpeningMargins>();
  const closed = new Set<string>();
  for (const placement of placements) {
    const occurrenceByNumber = new Map<string, number>();
    for (const pad of placementPads(placement)) {
      const occurrence = occurrenceByNumber.get(pad.number) ?? 0;
      occurrenceByNumber.set(pad.number, occurrence + 1);
      const layers = (pad as { layers?: readonly string[] }).layers;
      const key = padItemKey(placement.id, pad.number, occurrence);
      const local = pad as OpeningMargins;
      if (local.solderMaskExpansionMm != null || local.solderPasteExpansionMm != null || local.solderPasteRatio != null)
        margins.set(key, local);
      if (!layers || layers.includes(`*.${opening}`)) continue;
      for (const face of FACES)
        if (!layers.includes(`${sideOn(placement, face)}.${opening}`))
          closed.add(padOpeningKey(face, key));
    }
  }
  return { closed, margins };
}

/** The stencil windows of one placement on one face, in world coordinates. */
export function placementPasteWindows(
  placement: PcbPlacedPart,
  face: MaskFace,
): (PadCopperShape & OpeningMargins)[] {
  const preview = placement.footprint.preview as {
    pasteApertures?: readonly FootprintPasteAperture[];
  } | null;
  const layer = `${sideOn(placement, face)}.Paste`;
  return (preview?.pasteApertures ?? [])
    .filter((aperture) => aperture.layer === layer)
    .map(({ layer: _layer, ...aperture }) =>
      ({ ...aperture, ...padCopperShape(placement, { id: "", number: "", ...aperture }) }),
    );
}
