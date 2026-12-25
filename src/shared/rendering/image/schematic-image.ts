/**
 * A PNG of the schematic for an agent that looks at its drawing: the symbol
 * models, port glyphs and crossing gaps are the editor's own.
 */
import type {
  DesignerPlacedPart,
  DesignerPrimitive,
  DesignerSchematicProjection,
} from "../../../sdks/designer";
import { computeWireCrossingGaps } from "../../schematic-routing/crossing-gaps";
import {
  KLC_TEXT_SIZE_MM,
  NET_LABEL_FONT_MM,
  REFERENCE_OFFSET_MM,
} from "../index";
import { flattenGraphic } from "../pcb/artwork/silk-artwork";
import {
  drawRasterText,
  rasterTextWidth,
  type Rgb,
} from "../raster";
import { PORT_GLYPHS } from "../schematic-port-glyphs";
import type { PreviewLabel } from "../types";
import {
  areasOverlap,
  AreaBuilder,
  checkedArea,
  checkedLongestEdge,
  colorHex,
  counted,
  encoded,
  ImagePlot,
  isBoxInside,
  isDrawableArea,
  joinNumbers,
  LabelSpace,
  mixColor,
  RenderImageError,
  type DrawnImage,
  type ImageAreaMm,
  type ImageLegendEntry,
  type ImageMarker,
  type ImageTheme,
  type PlotBox,
  type RenderedImage,
} from "./image-frame";

export interface SchematicImageOptions {
  /** Window in schematic millimetres; default is the whole drawing. */
  areaMm?: ImageAreaMm;
  longestEdgePx?: number;
  /** Everything that belongs to none of these is dimmed. */
  highlight?: {
    /** Net ids or net names. */
    nets?: readonly string[];
    references?: readonly string[];
  };
  /** Default `true`. */
  grid?: boolean;
  markers?: readonly ImageMarker[];
}

const THEME: ImageTheme = {
  border: 0xecebe5,
  text: 0x2b2f36,
  frameLine: 0x8a8f98,
  grid: 0x000000,
  gridAlpha: 0.08,
};
const PAPER: Rgb = 0xfcfbf6;
const BODY: Rgb = 0x8c1d18;
const BODY_FILL: Rgb = 0xfff0b3;
const PIN_NAME: Rgb = 0x006b70;
const PIN_NUMBER: Rgb = 0xa3271f;
const PART_TEXT: Rgb = 0x111111;
const WIRE: Rgb = 0x0a8a3a;
const WIRE_COLLIDING: Rgb = 0xf07800;
const LABEL: Rgb = 0x1746c8;
const GROUND: Rgb = 0x3c4450;
const POWER: Rgb = 0xc01414;
const PORTAL: Rgb = 0x7a2fc0;
const NO_CONNECT: Rgb = 0x1746c8;
const OPEN_END: Rgb = 0xe0006c;

const NM_TO_MM = 1 / 1_000_000;
/** Font sizes are em heights in the editor; this is the cap height in them. */
const CAP_PER_EM = 0.72;
const MIN_TEXT_PX = 7;
const MAX_TEXT_PX = 26;
/** Below this natural size, enlarged pin texts would cover the symbols. */
const MIN_PIN_TEXT_PX = 4;
const DIM_KEEP = 0.25;

interface Pt {
  x: number;
  y: number;
}

/** Who gets the room first: references and net names, values, pin texts. */
const RANKS = ["identity", "value", "pin"] as const;
type TextRank = (typeof RANKS)[number];

/** One line of text, by the centre of its cap box. */
interface SchematicText {
  text: string;
  at: Pt;
  /** The point of the text that stays where it is at another size. */
  anchor: Pt;
  /** What the text names; it is missed when this is in view without it. */
  owner: ImageAreaMm;
  capMm: number;
  vertical: boolean;
  color: Rgb;
  lit: boolean;
  rank: TextRank;
  /** Other places for it when text has to be enlarged to stay readable. */
  elsewhere?: Pt[];
}

function toMm(p: Pt): Pt {
  return { x: p.x * NM_TO_MM, y: p.y * NM_TO_MM };
}

/** Local mm to sheet mm: mirror, turn, move. */
function placed(item: {
  positionNm: Pt;
  rotationDeg: number;
  mirrored?: boolean;
}): (p: Pt) => Pt {
  const rad = (item.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const origin = toMm(item.positionNm);
  const flip = item.mirrored ? -1 : 1;
  return (p) => ({
    x: origin.x + flip * p.x * cos - p.y * sin,
    y: origin.y + flip * p.x * sin + p.y * cos,
  });
}

function textWidthMm(text: string, capMm: number): number {
  // The stroke font is linear in its size.
  return rasterTextWidth(text, 1) * capMm;
}

function isUprightTurn(rotationDeg: number): boolean {
  return Math.round(rotationDeg / 90) % 2 === 0;
}

/**
 * Centre of a symbol label's cap box on the sheet. As in the editor, the anchor
 * turns with the part while the text itself keeps the label's own direction.
 */
function labelCentre(
  label: Pick<PreviewLabel, "at" | "rotationDeg" | "anchorX" | "anchorY">,
  text: string,
  capMm: number,
  part: DesignerPlacedPart,
): Pt {
  const anchor = placed(part)(label.at);
  const outward =
    label.anchorX === "left" ? 1 : label.anchorX === "right" ? -1 : 0;
  const along =
    (outward * (part.mirrored ? -1 : 1) * textWidthMm(text, capMm)) / 2;
  const up = label.anchorY.startsWith("top")
    ? -capMm / 2
    : label.anchorY.startsWith("bottom")
      ? capMm / 2
      : 0;
  const rad = (label.rotationDeg * Math.PI) / 180;
  return {
    x: anchor.x + along * Math.cos(rad) - up * Math.sin(rad),
    y: anchor.y + along * Math.sin(rad) + up * Math.cos(rad),
  };
}

export function renderSchematicImage(
  projection: DesignerSchematicProjection,
  options: SchematicImageOptions = {},
): RenderedImage {
  return encoded(drawSchematicImage(projection, options));
}

export function drawSchematicImage(
  projection: DesignerSchematicProjection,
  options: SchematicImageOptions = {},
): DrawnImage {
  const longestEdgePx = checkedLongestEdge(options.longestEdgePx);
  const lit = resolveHighlight(projection, options.highlight);
  const omitted: string[] = [];
  const isPlaced = ({ positionNm }: DesignerPlacedPart): boolean =>
    Number.isFinite(positionNm.x) && Number.isFinite(positionNm.y);
  const unplaceable = projection.parts.filter((part) => !isPlaced(part));
  if (unplaceable.length > 0) {
    omitted.push(
      `${counted(unplaceable.length, "part")} without a usable position not drawn: ${unplaceable.map((part) => part.reference).join(", ")}.`,
    );
    projection = { ...projection, parts: projection.parts.filter(isPlaced) };
  }
  const shade = (color: Rgb, on: boolean): Rgb =>
    on ? color : mixColor(PAPER, color, DIM_KEEP);

  const texts: SchematicText[] = [];
  const partAreas = new Map<string, ImageAreaMm>();
  for (const part of projection.parts) {
    const area = partArea(part);
    partAreas.set(part.id, area);
    texts.push(...partTexts(part, area, lit));
  }
  for (const label of projection.labels) {
    const at = toMm(label.positionNm);
    const capMm = NET_LABEL_FONT_MM * CAP_PER_EM;
    const anchor = { x: at.x + 0.7, y: at.y };
    texts.push({
      text: label.text,
      at: { x: anchor.x + textWidthMm(label.text, capMm) / 2, y: at.y },
      anchor,
      owner: pointArea(at),
      capMm,
      vertical: false,
      color: LABEL,
      lit: lit.label(label.id),
      rank: "identity",
    });
  }
  for (const primitive of projection.primitives) {
    const text = portText(primitive, lit.primitive(primitive.id));
    if (text) texts.push(text);
  }

  const extents = new AreaBuilder();
  for (const area of partAreas.values()) extents.addArea(area);
  for (const wire of projection.wires) {
    for (const p of wire.pointsNm) extents.add(p.x * NM_TO_MM, p.y * NM_TO_MM);
  }
  for (const primitive of projection.primitives) {
    const at = placed(primitive);
    for (const p of [
      { x: 0, y: 0 },
      ...PORT_GLYPHS[primitive.kind].flatMap(([a, b]) => [
        { x: a[0], y: a[1] },
        { x: b[0], y: b[1] },
      ]),
    ]) {
      const world = at(p);
      extents.add(world.x, world.y);
    }
  }
  for (const text of texts) {
    const half = textWidthMm(text.text, text.capMm) / 2;
    const w = text.vertical ? text.capMm / 2 : half;
    const h = text.vertical ? half : text.capMm / 2;
    extents.add(text.at.x - w, text.at.y - h);
    extents.add(text.at.x + w, text.at.y + h);
  }
  const requested = options.areaMm
    ? checkedArea(options.areaMm)
    : wholeSheet(extents.build());

  const legend = buildLegend(projection);
  const plot = new ImagePlot(requested, longestEdgePx, {
    mirrored: false,
    title: "SCHEMATIC",
    legend,
    theme: THEME,
  });
  const { canvas, area } = plot;
  canvas.fillRect(
    plot.plot.x0,
    plot.plot.y0,
    plot.plot.x1,
    plot.plot.y1,
    PAPER,
  );
  if (options.grid !== false) plot.drawGrid();

  // Lit items are drawn last, so that a dimmed one never crosses them.
  const passes = lit.active ? [false, true] : [true];
  const runsByWire = computeWireCrossingGaps(
    projection.wires,
    projection.junctions,
  );
  for (const on of passes) {
    for (const colliding of [false, true]) {
      for (const wire of projection.wires) {
        if (lit.wire(wire.id) !== on) continue;
        if ((wire.routeStatus === "colliding") !== colliding) continue;
        for (const run of runsByWire.get(wire.id) ?? [wire.pointsNm]) {
          plot.addLine(run.map(toMm), 0.18, 1.8);
        }
      }
      canvas.fill(shade(colliding ? WIRE_COLLIDING : WIRE, on));
    }
  }
  // A junction dot belongs to the wires through it.
  const litPoints = new Set<string>();
  if (lit.active) {
    for (const wire of projection.wires) {
      if (!lit.wire(wire.id)) continue;
      for (const p of wire.pointsNm) litPoints.add(`${p.x}:${p.y}`);
    }
  }
  for (const on of passes) {
    for (const junction of projection.junctions) {
      const isOn =
        !lit.active || litPoints.has(`${junction.xNm}:${junction.yNm}`);
      if (isOn !== on) continue;
      plot.addDisc(toMm({ x: junction.xNm, y: junction.yNm }), 0.32);
    }
    canvas.fill(shade(WIRE, on));
  }

  for (const on of passes) {
    for (const part of projection.parts) {
      if (!areasOverlap(partAreas.get(part.id)!, area)) continue;
      drawPartBody(plot, part, on, lit, shade);
    }
    for (const kind of ["gnd", "pwr", "net_portal"] as const) {
      for (const primitive of projection.primitives) {
        if (primitive.kind !== kind || lit.primitive(primitive.id) !== on) {
          continue;
        }
        const at = placed(primitive);
        for (const [a, b] of PORT_GLYPHS[kind]) {
          plot.addLine(
            [at({ x: a[0], y: a[1] }), at({ x: b[0], y: b[1] })],
            0.15,
            1.5,
          );
        }
      }
      canvas.fill(
        shade({ gnd: GROUND, pwr: POWER, net_portal: PORTAL }[kind], on),
      );
    }
  }
  drawPinMarks(plot, projection, lit, shade);

  const { small, cut } = drawTexts(plot, texts, shade);
  if (small > 0) {
    omitted.push(
      `${counted(small, "text")} too small or too crowded to read at this scale; draw a smaller area.`,
    );
  }
  if (cut > 0) {
    omitted.push(
      `${counted(cut, "text")} cut off by the edge of the drawn area, though what they name is in it; draw a larger area.`,
    );
  }
  const outside = projection.parts.filter(
    (part) => !areasOverlap(partAreas.get(part.id)!, area),
  ).length;
  if (outside > 0) {
    omitted.push(`${counted(outside, "part")} outside the drawn area.`);
  }
  omitted.push(...plot.drawMarkers(options.markers ?? []));
  plot.drawFrame(options.grid !== false);
  omitted.push(...plot.omissions());

  return {
    pixels: canvas.pixels,
    widthPx: canvas.width,
    heightPx: canvas.height,
    frame: plot.frame,
    caption:
      "Schematic. X increases to the right, Y increases upwards, in schematic millimetres.",
    legend,
    omitted,
  };
}

// ------------------------------------------------------------- highlight

interface Lit {
  active: boolean;
  part(id: string): boolean;
  /** The part carries a pin of a highlighted net. */
  touched(part: DesignerPlacedPart): boolean;
  pin(id: string): boolean;
  wire(id: string): boolean;
  label(id: string): boolean;
  primitive(id: string): boolean;
}

function resolveHighlight(
  projection: DesignerSchematicProjection,
  highlight: SchematicImageOptions["highlight"],
): Lit {
  const nets = highlight?.nets ?? [];
  const references = highlight?.references ?? [];
  const active = nets.length + references.length > 0;
  const ids = new Set<string>();
  for (const wanted of nets) {
    const found = projection.nets.filter(
      (net) => net.id === wanted || net.name === wanted,
    );
    if (found.length === 0) {
      throw new RenderImageError(
        `There is no net "${wanted}" in this schematic.`,
      );
    }
    for (const net of found) {
      for (const list of [
        net.pinIds,
        net.wireIds,
        net.labelIds,
        net.primitiveIds,
      ]) {
        for (const id of list) ids.add(id);
      }
    }
  }
  for (const reference of references) {
    const found = projection.parts.filter((p) => p.reference === reference);
    if (found.length === 0) {
      throw new RenderImageError(
        `There is no part "${reference}" in this schematic.`,
      );
    }
    for (const part of found) {
      ids.add(part.id);
      for (const pin of part.pins) ids.add(pin.id);
    }
  }
  const has = (id: string): boolean => !active || ids.has(id);
  return {
    active,
    part: has,
    pin: has,
    wire: has,
    label: has,
    primitive: has,
    touched: (part) => has(part.id) || part.pins.some((pin) => has(pin.id)),
  };
}

// ----------------------------------------------------------------- parts

/** The placed pin a symbol pin or its label belongs to. */
function pinsByKey(part: DesignerPlacedPart): Map<string, string> {
  return new Map(part.pins.map((pin) => [pin.originPinKey, pin.id]));
}

/** Body and pins; the model's own bounds count its texts as well. */
function partArea(part: DesignerPlacedPart): ImageAreaMm {
  const at = placed(part);
  const out = new AreaBuilder();
  const add = (p: Pt): void => {
    const world = at(p);
    out.add(world.x, world.y);
  };
  for (const graphic of part.symbol.preview.graphics) {
    flattenGraphic(graphic)?.pointsMm.forEach(add);
  }
  for (const pin of part.symbol.preview.pins) {
    add(pin.anchor);
    add(pin.bodyEnd);
  }
  return out.build() ?? pointArea(at({ x: 0, y: 0 }));
}

function partTexts(
  part: DesignerPlacedPart,
  owner: ImageAreaMm,
  lit: Lit,
): SchematicText[] {
  const model = part.symbol.preview;
  const pinIds = pinsByKey(part);
  const texts: SchematicText[] = [];
  const add = (
    label: Omit<PreviewLabel, "id" | "text">,
    text: string,
    look: Pick<SchematicText, "color" | "lit" | "rank">,
  ): void => {
    const capMm = label.fontSizeMm * CAP_PER_EM;
    if (!(capMm > 0)) return;
    const anchor = placed(part)(label.at);
    texts.push({
      text,
      at: labelCentre(label, text, capMm, part),
      anchor,
      // A pin's texts name the pin, not the whole part.
      owner: look.rank === "pin" ? pointArea(anchor) : owner,
      capMm,
      vertical: !isUprightTurn(label.rotationDeg),
      ...look,
    });
  };

  const reference = model.labels.find((label) => label.role === "reference");
  const value = part.value.trim();
  const partLook = { color: PART_TEXT, lit: lit.touched(part) };
  if (value.length > 0) {
    const fontSizeMm = reference?.fontSizeMm ?? KLC_TEXT_SIZE_MM;
    const { bounds } = model;
    const above = reference?.at ?? {
      x: ((bounds?.minX ?? -1) + (bounds?.maxX ?? 1)) / 2,
      y: (bounds?.maxY ?? 0) + REFERENCE_OFFSET_MM,
    };
    add(
      {
        at: { x: above.x, y: above.y - fontSizeMm * 1.25 },
        fontSizeMm,
        rotationDeg: 0,
        anchorX: "center",
        anchorY: "bottom",
      },
      value,
      { ...partLook, rank: "value" },
    );
  }
  for (const label of stackedPinLabels(model.labels)) {
    // The library's value text gives way to the part's own value.
    if (label.role === "value") continue;
    if (label.role === "reference") {
      add(label, part.reference, { ...partLook, rank: "identity" });
      continue;
    }
    if (label.role !== "pin-name" && label.role !== "pin-number") {
      add(label, label.text, {
        color: PART_TEXT,
        lit: lit.part(part.id),
        rank: "value",
      });
      continue;
    }
    // KiCad's name for a pin without a name.
    if (label.text === "~") continue;
    // A pin's label ids are the pin's own id plus a suffix.
    const pins = label.ids.map((id) =>
      pinIds.get(id.replace(/:(name|number)$/, "")),
    );
    add(label, label.text, {
      color: label.role === "pin-number" ? PIN_NUMBER : PIN_NAME,
      lit: pins.some((id) =>
        id === undefined ? lit.part(part.id) : lit.pin(id),
      ),
      rank: "pin",
    });
  }
  separateValue(texts);
  return texts;
}

/**
 * Pins stacked on one point have their texts on top of each other; the picture
 * writes one text for all of them.
 */
function stackedPinLabels(
  labels: readonly PreviewLabel[],
): Array<PreviewLabel & { ids: string[] }> {
  const stacks = new Map<string, PreviewLabel[]>();
  for (const label of labels) {
    const pin = label.role === "pin-name" || label.role === "pin-number";
    const key = pin
      ? `${label.role}|${label.at.x}|${label.at.y}|${label.rotationDeg}`
      : label.id;
    const stack = stacks.get(key);
    if (stack) stack.push(label);
    else stacks.set(key, [label]);
  }
  return [...stacks.values()].map((stack) => {
    const texts = stack.map((label) => label.text);
    return {
      ...stack[0]!,
      ids: stack.map((label) => label.id),
      text:
        stack[0]!.role === "pin-number"
          ? joinNumbers(texts)
          : [...new Set(texts)].join("/"),
    };
  });
}

/**
 * In a turned part the editor's rule lays the value over the part's own
 * reference; no placement can cure that, so the picture stacks the two.
 */
function separateValue(texts: readonly SchematicText[]): void {
  const reference = texts.find((text) => text.rank === "identity");
  const value = texts.find((text) => text.rank === "value");
  if (!reference || !value || reference.vertical) return;
  const clear =
    (textWidthMm(reference.text, reference.capMm) +
      textWidthMm(value.text, value.capMm)) /
    2;
  if (
    Math.abs(reference.at.x - value.at.x) < clear &&
    Math.abs(reference.at.y - value.at.y) < reference.capMm
  ) {
    const lineMm = reference.capMm / CAP_PER_EM;
    value.at = { x: reference.at.x, y: reference.at.y - lineMm * 1.25 };
    value.anchor = value.at;
    reference.anchor = reference.at;
  }
}

function drawPartBody(
  plot: ImagePlot,
  part: DesignerPlacedPart,
  on: boolean,
  lit: Lit,
  shade: (color: Rgb, on: boolean) => Rgb,
): void {
  const { canvas } = plot;
  const at = placed(part);
  const model = part.symbol.preview;
  if (lit.part(part.id) === on) {
    for (const graphic of model.graphics) {
      const flat = flattenGraphic(graphic);
      if (!flat) continue;
      const points = flat.pointsMm.map(at);
      const extent = new AreaBuilder();
      for (const p of points) extent.add(p.x, p.y);
      const taken = extent.build();
      if (taken) plot.labels.take(plot.boxPx(taken), LabelSpace.SHAPE);
      if (flat.filled) {
        plot.addRing(points);
        canvas.fill(shade(BODY_FILL, on));
      }
      plot.addLine(points, graphic.strokeWidthMm, 1.4);
      canvas.fill(shade(BODY, on));
    }
  }
  const pinIds = pinsByKey(part);
  for (const pin of model.pins) {
    const id = pinIds.get(pin.id);
    if ((id === undefined ? lit.part(part.id) : lit.pin(id)) !== on) continue;
    plot.addLine([at(pin.anchor), at(pin.bodyEnd)], 0.1, 1.4);
  }
  canvas.fill(shade(BODY, on));
}

/** No-connect crosses, power-source flags, and pins that lead nowhere. */
function drawPinMarks(
  plot: ImagePlot,
  projection: DesignerSchematicProjection,
  lit: Lit,
  shade: (color: Rgb, on: boolean) => Rgb,
): void {
  const { canvas } = plot;
  const joined = joinedPinIds(projection);
  const around = (p: Pt, points: Array<[number, number]>): Pt[] =>
    points.map(([dx, dy]) => ({ x: p.x + dx, y: p.y + dy }));
  for (const part of projection.parts) {
    for (const pin of part.pins) {
      const p = toMm(pin.worldPositionNm);
      const on = lit.pin(pin.id);
      if (pin.electricalIntent === "no_connect") {
        plot.addLine(
          around(p, [
            [-0.6, -0.6],
            [0.6, 0.6],
          ]),
          0.15,
          1.6,
        );
        plot.addLine(
          around(p, [
            [-0.6, 0.6],
            [0.6, -0.6],
          ]),
          0.15,
          1.6,
        );
        canvas.fill(shade(NO_CONNECT, on));
      } else if (!joined.has(pin.id) && pin.electricalType !== "no_connect") {
        drawOpenEnd(plot, p, shade(OPEN_END, on));
      }
      if (pin.electricalIntent === "power_source") {
        plot.addLine(
          around(p, [
            [0, 0],
            [0, 1.4],
            [0.9, 1.05],
            [0, 0.7],
          ]),
          0.12,
          1.4,
        );
        canvas.fill(shade(POWER, on));
      }
    }
  }
  for (const item of [
    ...projection.labels.map((l) => ({ item: l, on: lit.label(l.id) })),
    ...projection.primitives.map((p) => ({ item: p, on: lit.primitive(p.id) })),
  ]) {
    if (item.item.attached !== false) continue;
    drawOpenEnd(plot, toMm(item.item.positionNm), shade(OPEN_END, item.on));
  }
}

function drawOpenEnd(plot: ImagePlot, at: Pt, color: Rgb): void {
  const { canvas } = plot;
  const x = plot.xPx(at.x);
  const y = plot.yPx(at.y);
  const r = Math.max(3, plot.lengthPx(0.45));
  canvas.circle(x, y, r + 0.8);
  canvas.circle(x, y, r - 0.8);
  canvas.fill(color, 1, "evenodd");
}

function joinedPinIds(projection: DesignerSchematicProjection): Set<string> {
  const joined = new Set<string>();
  for (const net of projection.nets) {
    const members =
      net.pinIds.length +
      net.wireIds.length +
      net.labelIds.length +
      net.primitiveIds.length;
    if (members > 1) for (const id of net.pinIds) joined.add(id);
  }
  return joined;
}

// ----------------------------------------------------- ports, text, frame

function portText(
  primitive: DesignerPrimitive,
  lit: boolean,
): SchematicText | null {
  if (primitive.kind !== "pwr" && primitive.kind !== "net_portal") return null;
  const text =
    primitive.kind === "pwr" ? primitive.railText : primitive.portalText;
  const capMm = NET_LABEL_FONT_MM * CAP_PER_EM;
  const half = textWidthMm(text, capMm) / 2;
  const turned = !isUprightTurn(primitive.rotationDeg);
  const at = placed(primitive);
  const [anchor, centre] =
    primitive.kind === "pwr"
      ? [at({ x: 0, y: 3.18 }), at({ x: 0, y: 3.18 + capMm / 2 })]
      : [at({ x: -5, y: 0 }), at({ x: -5 - half, y: 0 })];
  return {
    text,
    at: centre,
    anchor,
    owner: pointArea(toMm(primitive.positionNm)),
    capMm,
    vertical: turned,
    color: primitive.kind === "pwr" ? POWER : PORTAL,
    lit,
    rank: "identity",
    // A short name also fits into the portal's own outline.
    ...(primitive.kind === "net_portal" && 2 * half < 3.6
      ? { elsewhere: [at({ x: -2.6, y: 0 })] }
      : {}),
  };
}

function pointArea(p: Pt): ImageAreaMm {
  return { minXMm: p.x, minYMm: p.y, maxXMm: p.x, maxYMm: p.y };
}

/**
 * Write every text of the window: at its own size where that can be read, else
 * enlarged where there is room. `small` counts texts without room, `cut` texts
 * that the window's edge takes away from something it shows.
 */
function drawTexts(
  plot: ImagePlot,
  texts: readonly SchematicText[],
  shade: (color: Rgb, on: boolean) => Rgb,
): { small: number; cut: number } {
  const centreAt = (text: SchematicText, sizePx: number): Pt => {
    const scale = sizePx / plot.lengthPx(text.capMm);
    const { at, anchor } = text;
    return {
      x: plot.xPx(anchor.x + (at.x - anchor.x) * scale),
      y: plot.yPx(anchor.y + (at.y - anchor.y) * scale),
    };
  };
  const boxAt = (text: SchematicText, p: Pt, sizePx: number): PlotBox =>
    plot.textBox(text.text, p.x, p.y, sizePx, text.vertical);
  const look = (text: SchematicText) => ({
    vertical: text.vertical,
    color: shade(text.color, text.lit),
    halo: PAPER,
  });
  const write = (text: SchematicText, p: Pt, sizePx: number): void => {
    drawRasterText(plot.canvas, text.text, p.x, p.y, {
      sizePx,
      ...look(text),
    });
    plot.labels.take(boxAt(text, p, sizePx), LabelSpace.TEXT);
  };

  let small = 0;
  let cut = 0;
  const readable: SchematicText[] = [];
  const enlarged: SchematicText[] = [];
  const atEdge: SchematicText[] = [];
  for (const rank of RANKS) {
    for (const text of texts) {
      if (text.rank !== rank || text.text.length === 0) continue;
      const natural = plot.lengthPx(text.capMm);
      const sizePx = Math.max(MIN_TEXT_PX, Math.min(MAX_TEXT_PX, natural));
      const box = boxAt(text, centreAt(text, sizePx), sizePx);
      if (isBoxInside(box, plot.plot)) {
        (natural < MIN_TEXT_PX ? enlarged : readable).push(text);
      } else if (areasOverlap(text.owner, plot.area)) {
        atEdge.push(text);
      } else if (natural >= MIN_TEXT_PX) {
        // It names something outside: the window shows what falls into it.
        readable.push(text);
      }
    }
  }
  // Later texts cover earlier ones, so the important ones come last.
  for (const rank of [...RANKS].reverse()) {
    for (const text of readable) {
      if (text.rank !== rank) continue;
      const sizePx = Math.min(MAX_TEXT_PX, plot.lengthPx(text.capMm));
      write(text, centreAt(text, sizePx), sizePx);
    }
  }

  for (const text of enlarged) {
    const natural = plot.lengthPx(text.capMm);
    if (text.rank === "pin" && natural < MIN_PIN_TEXT_PX) {
      small += 1;
      continue;
    }
    const first = centreAt(text, MIN_TEXT_PX);
    const spots = [
      first,
      ...(text.elsewhere ?? []).map((p) => ({
        x: plot.xPx(p.x),
        y: plot.yPx(p.y),
      })),
    ];
    if (text.rank !== "pin") {
      for (const lines of [1, -1, 2, -2]) {
        spots.push({ x: first.x, y: first.y - lines * MIN_TEXT_PX * 1.6 });
      }
    }
    // Beside a symbol when there is room, on it rather than not at all.
    const avoid =
      text.rank === "pin"
        ? [LabelSpace.TEXT]
        : [LabelSpace.TEXT | LabelSpace.SHAPE, LabelSpace.TEXT];
    const drawn = avoid.some((space) =>
      spots.some((at) =>
        plot.tryText(text.text, at.x, at.y, {
          sizePx: MIN_TEXT_PX,
          ...look(text),
          avoid: space,
        }),
      ),
    );
    if (!drawn) small += 1;
  }

  for (const text of atEdge) {
    const natural = plot.lengthPx(text.capMm);
    if (text.rank === "pin" && natural < MIN_PIN_TEXT_PX) {
      small += 1;
      continue;
    }
    if (!writeAtEdge(text, Math.min(MAX_TEXT_PX, natural))) cut += 1;
  }
  return { small, cut };

  /** Smaller from the same anchor, or else moved into the window. */
  function writeAtEdge(text: SchematicText, wantedPx: number): boolean {
    const free = (p: Pt, sizePx: number): boolean =>
      plot.labels.isFree(boxAt(text, p, sizePx), LabelSpace.TEXT);
    for (let sizePx = wantedPx; sizePx >= MIN_TEXT_PX; sizePx -= 1) {
      const p = centreAt(text, sizePx);
      if (free(p, sizePx)) {
        write(text, p, sizePx);
        return true;
      }
    }
    for (const sizePx of [Math.max(MIN_TEXT_PX, wantedPx), MIN_TEXT_PX]) {
      const p = plot.insidePlot(boxAt(text, centreAt(text, sizePx), sizePx));
      const step = sizePx * 1.6;
      for (const shift of [0, step, -step, 2 * step, -2 * step]) {
        const spot = { x: p.x, y: p.y + shift };
        if (free(spot, sizePx)) {
          write(text, spot, sizePx);
          return true;
        }
      }
    }
    return false;
  }
}

function wholeSheet(content: ImageAreaMm | null): ImageAreaMm {
  if (!content) return { minXMm: -50, minYMm: -30, maxXMm: 50, maxYMm: 30 };
  if (!isDrawableArea(content)) {
    throw new RenderImageError(
      `The schematic spans x ${content.minXMm} to ${content.maxXMm} mm and y ${content.minYMm} to ${content.maxYMm} mm, too much for one picture; pass areaMm.`,
    );
  }
  // A single small part should not fill the picture.
  const padX = Math.max(3, (40 - (content.maxXMm - content.minXMm)) / 2);
  const padY = Math.max(3, (25 - (content.maxYMm - content.minYMm)) / 2);
  return {
    minXMm: content.minXMm - padX,
    minYMm: content.minYMm - padY,
    maxXMm: content.maxXMm + padX,
    maxYMm: content.maxYMm + padY,
  };
}

function buildLegend(
  projection: DesignerSchematicProjection,
): ImageLegendEntry[] {
  const { parts, wires, labels, primitives } = projection;
  const joined = joinedPinIds(projection);
  const pins = parts.flatMap((part) => part.pins);
  const kinds = new Set(primitives.map((p) => p.kind));
  const entries: Array<[boolean, string, Rgb]> = [
    [parts.length > 0, "symbol", BODY],
    [wires.length > 0, "wire, dot = junction", WIRE],
    [
      wires.some((w) => w.routeStatus === "colliding"),
      "wire over other items",
      WIRE_COLLIDING,
    ],
    [labels.length > 0, "net label", LABEL],
    [kinds.has("gnd"), "ground", GROUND],
    [kinds.has("pwr"), "power rail", POWER],
    [kinds.has("net_portal"), "net portal", PORTAL],
    [
      pins.some((pin) => pin.electricalIntent === "no_connect"),
      "no connect (cross)",
      NO_CONNECT,
    ],
    [
      pins.some(
        (pin) =>
          pin.electricalIntent !== "no_connect" &&
          pin.electricalType !== "no_connect" &&
          !joined.has(pin.id),
      ) || [...labels, ...primitives].some((item) => item.attached === false),
      "not connected (ring)",
      OPEN_END,
    ],
  ];
  return entries
    .filter(([present]) => present)
    .map(([, label, color]) => ({ label, color: colorHex(color) }));
}
