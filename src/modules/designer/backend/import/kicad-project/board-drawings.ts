/**
 * Text and drawings that belong to the board itself (`gr_*`): labels at
 * connectors, a version number, a logo. Silkscreen, fabrication and courtyard
 * layers become free texts and shapes; what those cannot hold is named.
 */

import type {
  KicadProjectImportWarning,
  PcbOverlayLayer,
  PcbOverlayShape,
  PcbOverlayText,
  PcbPointMm,
} from "../../../../../sdks/designer";
import type { ParsedKicadPcbGraphic } from "../../../../library/backend/infrastructure/parsers/kicad/kicad-pcb-parser";
import { tessellateArcChords } from "../../../../library/backend/infrastructure/parsers/kicad/kicad-pcb-common";
import { DEFAULT_OVERLAY_STROKE_MM } from "../../../../../shared/rendering/pcb/artwork/silk-artwork";
import type { KicadBoardFrame, KicadPointMm } from "./kicad-frame";
import { kicadImportWarning } from "./report";

const LAYERS: Readonly<Record<string, PcbOverlayLayer>> = {
  "F.SilkS": "F.SilkS",
  "B.SilkS": "B.SilkS",
  "F.Silkscreen": "F.SilkS",
  "B.Silkscreen": "B.SilkS",
  "F.Fab": "F.Fab",
  "B.Fab": "B.Fab",
  "F.CrtYd": "F.CrtYd",
  "B.CrtYd": "B.CrtYd",
  "F.Courtyard": "F.CrtYd",
  "B.Courtyard": "B.CrtYd",
};

/** KiCad 9 `METRICS::m_InterlinePitch` × `STROKE_FONT::GetInterline`'s factor. */
const LINE_PITCH = 1.68 * 0.9583;
const ARC_CHORDS_PER_QUARTER = 16;
/** A filled shape may have no outline in KiCad; ours needs a width above zero. */
const NO_OUTLINE_MM = 0.01;

export interface ImportedBoardDrawings {
  texts: PcbOverlayText[];
  shapes: PcbOverlayShape[];
  warnings: KicadProjectImportWarning[];
}

export function boardDrawings(
  graphics: readonly ParsedKicadPcbGraphic[],
  frame: KicadBoardFrame,
): ImportedBoardDrawings {
  const out: ImportedBoardDrawings = { texts: [], shapes: [], warnings: [] };
  const lost = { copper: [] as string[], mask: [] as string[], knockout: [] as string[], style: [] as string[] };
  let notes = false;

  for (const graphic of graphics) {
    if (graphic.text?.hidden) continue;
    const layer = LAYERS[graphic.layer];
    if (!layer) {
      if (/\.Cu$/.test(graphic.layer)) lost.copper.push(nameOf(graphic, frame));
      else if (/\.(Mask|Paste)$/.test(graphic.layer)) lost.mask.push(nameOf(graphic, frame));
      // Edge.Cuts is the board outline, which has its own import.
      else if (graphic.layer !== "Edge.Cuts") notes = true;
      continue;
    }
    if (!graphic.text) {
      const shape = shapeOf(graphic, layer, frame);
      if (shape) out.shapes.push(shape);
      continue;
    }
    if (graphic.text.knockout) {
      lost.knockout.push(nameOf(graphic, frame));
      continue;
    }
    if (looksDifferent(graphic.text)) lost.style.push(nameOf(graphic, frame));
    out.texts.push(...textLines(graphic, graphic.text, layer, frame));
  }

  const warn = (code: Parameters<typeof kicadImportWarning>[0], items: string[]) => {
    if (items.length > 0) out.warnings.push(kicadImportWarning(code, { details: { items } }));
  };
  warn("board_copper_graphic_unsupported", lost.copper);
  warn("board_mask_graphic_unsupported", lost.mask);
  warn("board_text_knockout_unsupported", lost.knockout);
  warn("board_text_style_approximated", lost.style);
  if (notes) out.warnings.push(kicadImportWarning("board_graphic_layer_ignored"));
  return out;
}

type TextStyle = NonNullable<ParsedKicadPcbGraphic["text"]>;

function looksDifferent(text: TextStyle): boolean {
  const { sizeMm } = text;
  return (
    text.font !== null ||
    text.italic ||
    (sizeMm !== null && Math.abs(sizeMm.w - sizeMm.h) > 0.1 * sizeMm.h) ||
    // An overbar, `~{RST}`, or a variable that KiCad fills in, `${REVISION}`.
    /[~$]\{/.test(text.value)
  );
}

/** One free text per line, each centred on its line, as ours have no line breaks. */
function textLines(
  graphic: ParsedKicadPcbGraphic,
  text: TextStyle,
  layer: PcbOverlayLayer,
  frame: KicadBoardFrame,
): PcbOverlayText[] {
  const height = text.sizeMm?.h ?? 1;
  if (!(height > 0)) return [];
  const at = frame.pointMm(graphic.points[0]!);
  const rotationDeg = frame.textRotationDeg(text.rotationDeg);
  const rad = (rotationDeg * Math.PI) / 180;
  const lines = text.value.replaceAll("~{", "").replace(/\\n/g, "\n").split("\n");
  const last = lines.length - 1;
  const pitch = height * LINE_PITCH;
  const top = { top: -height / 2, center: (last * pitch) / 2, bottom: height / 2 + last * pitch }[text.justifyV];
  return lines.flatMap((line, index) => {
    const value = line.trim();
    if (!value) return [];
    const up = top - index * pitch;
    return {
      id: crypto.randomUUID(),
      layer,
      positionMm: { x: onNmGrid(at.x - up * Math.sin(rad)), y: onNmGrid(at.y + up * Math.cos(rad)) },
      text: value,
      fontSizeMm: height,
      rotationDeg,
      mirror: text.mirror,
      justify: text.justifyH,
      lockedAt: null,
    };
  });
}

function shapeOf(
  graphic: ParsedKicadPcbGraphic,
  layer: PcbOverlayLayer,
  frame: KicadBoardFrame,
): PcbOverlayShape | null {
  const at = (p: KicadPointMm): PcbPointMm => frame.pointMm(p);
  const points = graphic.points;
  let kind: PcbOverlayShape["kind"];
  let pointsMm: PcbPointMm[];
  switch (graphic.kind) {
    case "line":
    case "circle":
      kind = graphic.kind;
      pointsMm = points.map(at);
      break;
    case "rect": {
      const [a, b] = points.map(at) as [PcbPointMm, PcbPointMm];
      kind = "rect";
      pointsMm = [
        { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y) },
        { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y) },
      ];
      break;
    }
    case "arc": {
      const [start, mid, end] = points as [KicadPointMm, KicadPointMm, KicadPointMm];
      kind = "polyline";
      pointsMm = tessellateArcChords(start, mid, end, ARC_CHORDS_PER_QUARTER).map(at);
      break;
    }
    case "poly":
      kind = "polygon";
      pointsMm = points.map(at);
      break;
    default:
      return null;
  }
  if (pointsMm.length < 2 || pointsMm.every((p) => p.x === pointsMm[0]!.x && p.y === pointsMm[0]!.y)) return null;
  const filled = graphic.fill && kind !== "line" && kind !== "polyline";
  const width = graphic.strokeWidthMm ?? 0;
  return {
    id: crypto.randomUUID(),
    layer,
    kind,
    pointsMm,
    strokeWidthMm: width > 0 ? width : filled ? NO_OUTLINE_MM : DEFAULT_OVERLAY_STROKE_MM,
    fill: filled ? "solid" : "none",
    lockedAt: null,
  };
}

/** Where it was, in our coordinates: that is where it has to be drawn again. */
function nameOf(graphic: ParsedKicadPcbGraphic, frame: KicadBoardFrame): string {
  const at = frame.pointMm(graphic.points[0]!);
  const what = graphic.text ? `"${graphic.text.value}"` : graphic.kind === "poly" ? "polygon" : graphic.kind;
  return `${what} on ${graphic.layer} at ${at.x}, ${at.y} mm`;
}

function onNmGrid(mm: number): number {
  return Math.round(mm * 1e6) / 1e6;
}
