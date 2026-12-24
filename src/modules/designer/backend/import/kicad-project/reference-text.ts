/**
 * The printed reference name of one placed KiCad footprint. All parts with the
 * same footprint share one library copy, made from the first of them, so a name
 * that was moved, resized or hidden on another part is kept on its placement.
 */

import type {
  PcbPlacedPart,
  PcbReferenceText,
} from "../../../../../sdks/designer";
import type { ParsedKicadPcbFootprint } from "../../../../library/backend/infrastructure/parsers/kicad/kicad-pcb-parser";
import {
  GLYPH_ADVANCE,
  GLYPH_CAP_HEIGHT,
} from "../../../../../shared/rendering/pcb/artwork/stroke-font";
import { uprightLabelRotationDeg } from "../../../../../shared/rendering/pcb/footprint-labels";
import { printedReference } from "../../../../../shared/rendering/pcb/reference-text";
import { transformPadCenterMm } from "../../../../../shared/pcb-geometry/pad-geometry";
import type { KicadBoardFrame } from "./kicad-frame";

const SAME = 1e-6;

/** What the placement must say about its name; undefined when the library footprint already prints it so. */
export function importedReferenceText(
  fp: ParsedKicadPcbFootprint,
  placement: PcbPlacedPart,
  frame: KicadBoardFrame,
): PcbReferenceText | undefined {
  const source = fp.graphics.find((g) => g.propertyName === "Reference");
  const text = source?.text;
  if (!source || !text) return undefined;

  const back = placement.mirrored;
  // A board file keeps the text where the flipped footprint has it, with the
  // footprint's angle added (KF1 §4).
  const stored = frame.pointMm(source.points[0]!);
  const at = { x: stored.x, y: back ? -stored.y : stored.y };
  const rotationDeg = frame.textRotationDeg(
    back
      ? fp.rotationDeg - text.rotationDeg
      : text.rotationDeg - fp.rotationDeg,
  );
  const label = printedReference(placement.footprint.preview);
  const printed = label?.role === "reference" ? label : undefined;

  if (text.hidden || !/^[FB]\.Silk/.test(source.layer))
    return printed ? { atMm: at, rotationDeg, hidden: true } : undefined;

  const heightMm = text.sizeMm?.h ?? printed?.fontSizeMm ?? 1;
  const anchorY = text.justifyV === "center" ? "middle" : text.justifyV;
  if (
    printed &&
    Math.hypot(printed.at.x - at.x, printed.at.y - at.y) < SAME &&
    Math.abs(Math.sin(((printed.rotationDeg - rotationDeg) * Math.PI) / 360)) < SAME &&
    Math.abs(printed.fontSizeMm - heightMm) < SAME &&
    printed.anchorX === text.justifyH &&
    printed.anchorY === anchorY
  )
    return undefined;

  // KiCad's position is the justified corner or edge of the text; ours is its centre.
  const widthMm =
    (placement.reference.length * GLYPH_ADVANCE * heightMm) / GLYPH_CAP_HEIGHT;
  const toCentre = transformPadCenterMm(
    {
      x: { left: widthMm / 2, center: 0, right: -widthMm / 2 }[text.justifyH],
      y: { top: -heightMm / 2, center: 0, bottom: heightMm / 2 }[text.justifyV],
    },
    uprightLabelRotationDeg(rotationDeg, placement.rotationDeg, back),
    false,
  );
  return {
    atMm: { x: toNmGrid(at.x + toCentre.x), y: toNmGrid(at.y + toCentre.y) },
    rotationDeg,
    heightMm,
  };
}

function toNmGrid(mm: number): number {
  return Math.round(mm * 1e6) / 1e6;
}
