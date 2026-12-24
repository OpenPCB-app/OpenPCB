/**
 * What a list of pads lacks to be a footprint: silkscreen, courtyard, body
 * outline and the printed reference. The default lines keep clear of the pads,
 * so that no board check finds fault with them.
 */
import { FAB_PRESETS } from "../../../../shared/drc/fab-presets";
import { FOOTPRINT_AT_ORIGIN } from "../../../../shared/pcb-geometry/footprint-pads";
import { padOutlineWorldMm, padRoundedWorldMm, ringBounds } from "../../../../shared/pcb-geometry/pad-outline";
import { roundedGap, roundedSegment } from "../../../../shared/pcb-geometry/rounded-shape";
import { below, GEOM_EPS_MM } from "../../../../shared/pcb-geometry/tolerance";
import { DEFAULT_MASK_EXPANSION_MM } from "../../../../shared/rendering/pcb/artwork/mask-artwork";
import type { BoundsMm, FootprintRenderSourcePad, PointMm, PreviewGraphic, PreviewLabel } from "../../../../shared/rendering/types";
import { ImportValidationError } from "./import-validation-error";

/** The IPC-7351B generator of rendering-core draws with these, density "nominal". */
const FAB_LINE_WIDTH_MM = 0.1;
const COURTYARD_LINE_WIDTH_MM = 0.05;
const COURTYARD_EXCESS_MM = 0.25;
const SILK_TO_OPENING_MM = 0.2;

/** The generator's 0.12 mm silkscreen and 0.8 mm text are below what the fabricators print, so these are theirs. */
const PRESETS = Object.values(FAB_PRESETS);
const SILK_WIDTH_MM = Math.max(...PRESETS.map((preset) => preset.minSilkLineWidthMm));
const SILK_TEXT_MM = Math.max(...PRESETS.map((preset) => preset.minSilkTextHeightMm));
const FAB_SILK_TO_OPENING_MM = Math.max(...PRESETS.map((preset) => preset.silkToMaskMm ?? 0));

const SILK_TO_PAD_MM = SILK_TO_OPENING_MM + DEFAULT_MASK_EXPANSION_MM;
/** A shorter line prints as a dot. */
const MIN_SILK_LINE_MM = 2 * SILK_WIDTH_MM;
/** The mark at pin 1 is a filled circle three strokes wide. */
const DOT_RADIUS_MM = SILK_WIDTH_MM;
const DOT_REACH_MM = DOT_RADIUS_MM + SILK_WIDTH_MM / 2;

export interface DrawnMarkingsInput {
  pads: readonly FootprintRenderSourcePad[];
  /** Body of the part, centred on the origin. */
  bodyMm?: { width: number; height: number };
  /** Lines to print in place of the outline; an empty list prints none. */
  silkscreen?: readonly (readonly PointMm[])[];
}

export function drawnMarkings({ pads, bodyMm, silkscreen }: DrawnMarkingsInput): { graphics: PreviewGraphic[]; labels: PreviewLabel[] } {
  const boxes = pads.map(padBox);
  const body = bodyMm && { minX: -bodyMm.width / 2, minY: -bodyMm.height / 2, maxX: bodyMm.width / 2, maxY: bodyMm.height / 2 };
  const part = [...boxes, ...(body ? [body] : [])].reduce(union);
  const excess = grown(part, COURTYARD_EXCESS_MM);
  const keepOut = boxes.map((box) => grown(box, SILK_TO_PAD_MM + SILK_WIDTH_MM / 2));
  // Around the body, or around the whole part where the pads leave no room for that.
  const around = grown(part, SILK_TO_PAD_MM + SILK_WIDTH_MM / 2);
  const bodyOutline = body && pastPads(grown(body, SILK_WIDTH_MM / 2), keepOut, grown(excess, -SILK_WIDTH_MM / 2));
  const outline = bodyOutline && (silkscreen || outlineOf(bodyOutline, keepOut).length) ? bodyOutline : around;
  // The next part must not stand on a printed outline.
  const courtyard = outwards(silkscreen || outline !== around ? excess : union(excess, grown(around, SILK_WIDTH_MM / 2)));

  if (silkscreen) assertClearOfPads(silkscreen, pads);
  const printed = silkscreen ?? outlineOf(outline, keepOut);
  const mark = pinOneMark(pads, boxes, outline, courtyard);
  const labelBase = Math.max(courtyard.maxY, mark ? mark.y + DOT_REACH_MM : -Infinity) + SILK_TO_OPENING_MM;
  return {
    graphics: [
      ...printed.map((points): PreviewGraphic => ({ kind: "polyline", points: points.map(rounded), closed: false, fill: "none", strokeWidthMm: SILK_WIDTH_MM, layer: "F.SilkS" })),
      ...(mark ? [{ kind: "circle", center: rounded(mark), radiusMm: DOT_RADIUS_MM, fill: "solid", strokeWidthMm: SILK_WIDTH_MM, layer: "F.SilkS" } as const] : []),
      ...(body ? [rectangle(body, FAB_LINE_WIDTH_MM, "F.Fab")] : []),
      rectangle(courtyard, COURTYARD_LINE_WIDTH_MM, "F.CrtYd"),
    ],
    labels: [{ id: "ref", text: "REF**", at: rounded({ x: (courtyard.minX + courtyard.maxX) / 2, y: labelBase }), fontSizeMm: SILK_TEXT_MM, rotationDeg: 0,
      anchorX: "center", anchorY: "bottom", layer: "F.SilkS", role: "reference" }],
  };
}

const padBox = (pad: FootprintRenderSourcePad): BoundsMm => ringBounds(padOutlineWorldMm(FOOTPRINT_AT_ORIGIN, pad));
const grown = (box: BoundsMm, by: number): BoundsMm => ({ minX: box.minX - by, minY: box.minY - by, maxX: box.maxX + by, maxY: box.maxY + by });
const union = (a: BoundsMm, b: BoundsMm): BoundsMm => ({ minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) });
const rounded = ({ x, y }: PointMm): PointMm => ({ x: Math.round(x * 1e4) / 1e4 + 0, y: Math.round(y * 1e4) / 1e4 + 0 });

/** On the 0.01 mm grid of the KiCad library convention, never smaller. */
function outwards(box: BoundsMm): BoundsMm {
  const up = (value: number) => Math.ceil(value * 100 - 1e-6) / 100 + 0;
  return { minX: -up(-box.minX), minY: -up(-box.minY), maxX: up(box.maxX), maxY: up(box.maxY) };
}

function rectangle({ minX, minY, maxX, maxY }: BoundsMm, strokeWidthMm: number, layer: string): PreviewGraphic {
  const { x, y } = rounded({ x: minX, y: minY });
  const { x: width, y: height } = rounded({ x: maxX - minX, y: maxY - minY });
  return { kind: "rect", x, y, width, height, fill: "none", strokeWidthMm, layer };
}

/** Sides that pads would cut into pieces, moved out until they pass them, if that is still within the courtyard. */
function pastPads(outline: BoundsMm, keepOut: readonly BoundsMm[], limit: BoundsMm): BoundsMm {
  const onSide = (axis: "X" | "Y", side: "min" | "max") => {
    const [from, to, other] = [`min${axis}`, `max${axis}`, axis === "X" ? "Y" : "X"] as [keyof BoundsMm, keyof BoundsMm, "X" | "Y"];
    const line = outline[`${side}${axis}`];
    const ends = keepOut
      .filter((box) => isBetween(line, box[from], box[to]) && box[`max${other}`] > outline[`min${other}`] && box[`min${other}`] < outline[`max${other}`])
      .map((box) => box[`${side}${axis}`]);
    const past = side === "min" ? Math.min(line, ...ends) : Math.max(line, ...ends);
    return side === "min" ? (past >= limit[from] - GEOM_EPS_MM ? past : line) : past <= limit[to] + GEOM_EPS_MM ? past : line;
  };
  return { minX: onSide("X", "min"), minY: onSide("Y", "min"), maxX: onSide("X", "max"), maxY: onSide("Y", "max") };
}

/** The sides of a rectangle without the stretches that come too near to a pad. */
function outlineOf({ minX, minY, maxX, maxY }: BoundsMm, keepOut: readonly BoundsMm[]): PointMm[][] {
  const across = (y: number) => freeParts(minX, maxX, keepOut.filter((box) => isBetween(y, box.minY, box.maxY)).map((box) => [box.minX, box.maxX]))
    .map(([from, to]) => [{ x: from, y }, { x: to, y }]);
  const along = (x: number) => freeParts(minY, maxY, keepOut.filter((box) => isBetween(x, box.minX, box.maxX)).map((box) => [box.minY, box.maxY]))
    .map(([from, to]) => [{ x, y: from }, { x, y: to }]);
  return [...across(minY), ...across(maxY), ...along(minX), ...along(maxX)];
}

const isBetween = (value: number, from: number, to: number) => value > from + GEOM_EPS_MM && value < to - GEOM_EPS_MM;

function freeParts(from: number, to: number, blocked: Array<[number, number]>): Array<[number, number]> {
  const free: Array<[number, number]> = [];
  let start = from;
  for (const [low, high] of [...blocked.sort((a, b) => a[0] - b[0]), [to, to]] as const) {
    if (Math.min(low, to) - start >= MIN_SILK_LINE_MM) free.push([start, Math.min(low, to)]);
    start = Math.max(start, high);
  }
  return free;
}

/**
 * Beside pad 1, or beyond the outline where the pad lies under the part. Of the free places the one that
 * reaches least beyond the courtyard, where the next part stands; null when every place is nearer to another pad.
 */
function pinOneMark(pads: readonly FootprintRenderSourcePad[], boxes: readonly BoundsMm[], outline: BoundsMm, courtyard: BoundsMm): PointMm | null {
  const numbers = pads.map((pad) => pad.number);
  const first = Math.max(0, ["1", "A1"].map((number) => numbers.indexOf(number)).find((index) => index >= 0) ?? 0);
  const box = boxes[first]!;
  const beside = SILK_TO_PAD_MM + DOT_REACH_MM;
  const beyond = grown(outline, SILK_WIDTH_MM + DOT_REACH_MM);
  const center = { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
  const underPart = ({ x, y }: PointMm) => isBetween(x, beyond.minX, beyond.maxX) && isBetween(y, beyond.minY, beyond.maxY);
  const places = [
    [{ x: box.minX - beside, y: center.y }, { x: beyond.minX, y: center.y }],
    [{ x: center.x, y: box.maxY + beside }, { x: center.x, y: beyond.maxY }],
    [{ x: center.x, y: box.minY - beside }, { x: center.x, y: beyond.minY }],
    [{ x: box.maxX + beside, y: center.y }, { x: beyond.maxX, y: center.y }],
  ].map(([near, far]) => (underPart(near!) ? far! : near!));
  const overhang = ({ x, y }: PointMm) => DOT_REACH_MM + Math.max(courtyard.minX - x, x - courtyard.maxX, courtyard.minY - y, y - courtyard.maxY);
  const isAtPinOne = (place: PointMm) => boxes.every((other, index) => distance(place, other) > beside - GEOM_EPS_MM &&
    (["", numbers[first]].includes(numbers[index]) || distance(place, other) > distance(place, box)));
  return places
    .filter(isAtPinOne)
    .sort((a, b) => overhang(a) - overhang(b))[0] ?? null;
}

const distance = ({ x, y }: PointMm, box: BoundsMm) => Math.hypot(Math.max(box.minX - x, 0, x - box.maxX), Math.max(box.minY - y, 0, y - box.maxY));

function assertClearOfPads(lines: readonly (readonly PointMm[])[], pads: readonly FootprintRenderSourcePad[]): void {
  const required = FAB_SILK_TO_OPENING_MM + DEFAULT_MASK_EXPANSION_MM;
  const shapes = pads.map((pad) => padRoundedWorldMm(FOOTPRINT_AT_ORIGIN, pad, padOutlineWorldMm(FOOTPRINT_AT_ORIGIN, pad)));
  lines.forEach((points, line) => {
    if (points.length < 2) throw new ImportValidationError(`Silkscreen line ${line + 1} needs two points or more.`);
    for (let index = 1; index < points.length; index += 1) {
      const stroke = roundedSegment(points[index - 1]!, points[index]!, SILK_WIDTH_MM / 2);
      for (const [padIndex, pad] of pads.entries()) {
        const gap = roundedGap(stroke, shapes[padIndex]!);
        if (!below(gap, required)) continue;
        const where = `${pad.number ? `pad ${pad.number}` : "the hole"} at [${pad.centerMm.x}, ${pad.centerMm.y}]`;
        throw new ImportValidationError(`Silkscreen line ${line + 1} ${gap > 0 ? `is ${gap.toFixed(3)} mm from` : "runs over"} ${where}. Keep its ${SILK_WIDTH_MM} mm wide stroke ${required.toFixed(3)} mm away.`);
      }
    }
  });
}
