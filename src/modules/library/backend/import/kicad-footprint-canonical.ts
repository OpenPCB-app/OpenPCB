/**
 * THE one K → C conversion of a parsed `.kicad_mod` in this repository (KF1 §2,
 * §4 row 1; docs/pcb-hardening/KF1-kicad-frame-contract.md).
 *
 * KiCad stores footprints Y-down; everything here is Y-up. The pinned
 * `@openpcb/kicad-import` copies the numbers as they are, which mirrors every
 * part, and its parser loses slotted drills. Both are corrected here, at the
 * import boundary, so nothing downstream ever converts again. A package that
 * exports `KICAD_FOOTPRINT_TRANSFORM_VERSION` converts for itself: then this
 * module only hands its result on.
 *
 * `raw` stays in the KiCad frame by contract. It gains the drill fields the
 * parser dropped, never a changed coordinate.
 */
import {
  buildFootprintPreviewFromParsed,
  type ParsedImportBundle,
} from "@openpcb/kicad-import";
import {
  parseSexpr,
  type ParsedKicadFootprint,
  type ParsedPad,
  type SExpr,
} from "@openpcb/kicad-parsers";
import { buildFootprintRenderModel } from "../../../../shared/rendering/footprint-preview-builder";
import type {
  FootprintRenderModel,
  FootprintRenderSourcePad,
  PreviewGraphic,
  PreviewLabel,
  PreviewWarning,
} from "../../../../shared/rendering/types";
import type { FootprintFrameProvenance } from "../../../../sdks/library/types";
import { norm360 } from "../../../../shared/kicad-frame/angles";
import {
  CANONICAL_FOOTPRINT_FRAME,
  expectedCentreV1,
} from "../../../../shared/pcb-geometry/footprint-frame";
import type { FootprintPasteAperture, OpeningMargins } from "../../../../shared/rendering/pcb/artwork/pad-openings";
import { rawPolyPoints } from "../../../../shared/pcb-geometry/raw-graphics";
import {
  readLayerNames,
  removesUnusedLayers,
  tessellateArcChords,
} from "../infrastructure/parsers/kicad/kicad-pcb-common";
import {
  installedKicadTransformVersion,
  KICAD_INTAKE_TRANSFORM_VERSION,
} from "./frame-qualification";

export const KICAD_INTAKE_TOOL = "openpcb/kicad-footprint-canonical";

type Pt = { x: number; y: number };

/** A parsed pad with the fields the pinned parser drops, read from the source. */
export interface KicadRawPad extends ParsedPad {
  /** `(drill oval W H)`, mm; `drillDiameter` is then the narrow axis. */
  drillSlot?: { width: number; height: number };
}

export interface KicadRawFootprint extends Omit<ParsedKicadFootprint, "pads"> {
  pads: KicadRawPad[];
}

/** A preview pad with the drill and layer fields the pinned type lacks. */
export interface CanonicalFootprintPad extends FootprintRenderSourcePad, OpeningMargins {
  readonly drillSlotMm?: { readonly widthMm: number; readonly heightMm: number };
  readonly drillOffsetMm?: Pt;
  readonly plated?: false;
  /** Every KiCad layer of the pad: tells mask and paste intent apart. */
  readonly layers?: readonly string[];
}

export interface CanonicalFootprintModel extends FootprintRenderModel {
  readonly pads: readonly CanonicalFootprintPad[];
  readonly pasteApertures?: readonly FootprintPasteAperture[];
  readonly frame?: FootprintFrameProvenance;
}

// ── Source fields the pinned parser drops ──────────────────────────────────

interface PadSource {
  slot?: { width: number; height: number };
  chamfered: boolean;
  clearance: boolean;
  maskMargin: number;
  pasteMargin: number;
  pasteRatio: number;
  /** It says itself how copper areas join it. */
  zoneConnection: boolean;
  /** It has no ring on a layer where nothing joins it. */
  removesUnusedLayers: boolean;
  /** Custom primitives outside the anchor, or a tapered trapezoid. */
  leavesAnchor: boolean;
  anchorCircle: boolean;
}

type Node = SExpr[];

function child(node: Node, tag: string): Node | null {
  for (const entry of node)
    if (Array.isArray(entry) && entry[0] === tag) return entry;
  return null;
}

function numeric(value: SExpr | undefined): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return value !== undefined && !Array.isArray(value) && Number.isFinite(n)
    ? n
    : null;
}

function point(node: Node | null): Pt | null {
  const x = numeric(node?.[1]);
  const y = numeric(node?.[2]);
  return x === null || y === null ? null : { x, y };
}

function nonZero(node: Node, tag: string): boolean {
  return (numeric(child(node, tag)?.[1]) ?? 0) !== 0;
}

/** Distances KiCad keeps on a pad, or on the footprint for all its pads. */
function ownDistances(node: Node) {
  return {
    clearance: nonZero(node, "clearance"),
    maskMargin: numeric(child(node, "solder_mask_margin")?.[1]) ?? 0,
    pasteMargin: numeric(child(node, "solder_paste_margin")?.[1]) ?? 0,
    pasteRatio: numeric(child(node, "solder_paste_margin_ratio")?.[1]) ??
      numeric(child(node, "solder_paste_ratio")?.[1]) ?? 0,
    // `(zone_connect 0)` means no connection at all, so zero counts here.
    zoneConnection: ZONE_CONNECTION_TAGS.some((tag) => child(node, tag) !== null),
  };
}

const ZONE_CONNECTION_TAGS = [
  "zone_connect",
  "thermal_width",
  "thermal_bridge_width",
  "thermal_bridge_angle",
  "thermal_gap",
];

const COPPER_EPS_MM = 1e-6;

/**
 * True when `p`, grown by `radius`, stays in a custom pad's anchor. The anchor is
 * convex, so a shape is inside when the points that span it are.
 */
type InAnchor = (p: Pt, radius: number) => boolean;

function anchorTest(w: number, h: number, circle: boolean): InAnchor {
  return circle
    ? (p, radius) => Math.hypot(p.x, p.y) + radius <= w / 2 + COPPER_EPS_MM
    : (p, radius) =>
        Math.abs(p.x) + radius <= w / 2 + COPPER_EPS_MM &&
        Math.abs(p.y) + radius <= h / 2 + COPPER_EPS_MM;
}

/** Points along a three-point arc, close enough that no copper hides between them. */
function arcPoints(node: Node): (Pt | null)[] {
  const [start, mid, end] = ["start", "mid", "end"].map((tag) =>
    point(child(node, tag)),
  );
  if (!start || !mid || !end) return [null];
  const mm = (p: Pt) => ({ xMm: p.x, yMm: p.y });
  return [
    mid,
    ...tessellateArcChords(mm(start), mm(mid), mm(end), 64).map((p) => ({
      x: p.xMm,
      y: p.yMm,
    })),
  ];
}

/** A Bézier lies in the hull of its control points; split it until that decides. */
function curveInAnchor(
  [a, b, c, d]: readonly [Pt, Pt, Pt, Pt],
  half: number,
  inside: InAnchor,
  depth = 0,
): boolean {
  if (!inside(a, half) || !inside(d, half)) return false;
  if (inside(b, half) && inside(c, half)) return true;
  if (depth === 12) return false;
  const middle = (p: Pt, q: Pt): Pt => ({ x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 });
  const [ab, bc, cd] = [middle(a, b), middle(b, c), middle(c, d)];
  const [abc, bcd] = [middle(ab, bc), middle(bc, cd)];
  const m = middle(abc, bcd);
  return (
    curveInAnchor([a, ab, abc, m], half, inside, depth + 1) &&
    curveInAnchor([m, bcd, cd, d], half, inside, depth + 1)
  );
}

/** False when a primitive reaches outside, or cannot be read. */
function primitiveInAnchor(item: Node, inside: InAnchor): boolean {
  const width = child(item, "width") ?? child(child(item, "stroke") ?? [], "width");
  const half = (numeric(width?.[1]) ?? 0) / 2;
  const at = (tag: string): Pt | null => point(child(item, tag));
  const all = (points: readonly (Pt | null)[]): boolean =>
    points.every((p) => p !== null && inside(p, half));
  switch (item[0]) {
    case "gr_poly":
      return (child(item, "pts") ?? [[]])
        .filter((entry): entry is Node => Array.isArray(entry))
        .every((entry) =>
          all(entry[0] === "arc" ? arcPoints(entry) : [point(entry)]),
        );
    case "gr_circle": {
      const c = at("center");
      const e = at("end");
      return !!c && !!e && inside(c, half + Math.hypot(e.x - c.x, e.y - c.y));
    }
    case "gr_line":
      return all([at("start"), at("end")]);
    case "gr_rect": {
      const a = at("start");
      const b = at("end");
      return !!a && !!b && all([a, b, { x: a.x, y: b.y }, { x: b.x, y: a.y }]);
    }
    case "gr_arc":
      return all(arcPoints(item));
    case "gr_curve": {
      const [a, b, c, d] = (child(item, "pts") ?? [])
        .filter((entry): entry is Node => Array.isArray(entry))
        .map(point);
      return !!a && !!b && !!c && !!d && curveInAnchor([a, b, c, d], half, inside);
    }
    // KiCad's box for the pad number and its thermal spoke template: not copper
    // (`SetIsProxyItem`, pcb_io_kicad_sexpr_parser.cpp).
    case "gr_bbox":
    case "gr_vector":
      return true;
    default:
      return false;
  }
}

function readPadSource(node: Node): PadSource {
  const drill = child(node, "drill");
  const size = child(node, "size");
  const w = numeric(size?.[1]) ?? 0;
  const h = numeric(size?.[2]) ?? w;
  const slotW = drill?.[1] === "oval" ? numeric(drill[2]) : null;
  const anchorCircle = child(child(node, "options") ?? [], "anchor")?.[1] === "circle";
  const inside = anchorTest(w, h, anchorCircle);
  const taper = child(node, "rect_delta");
  return {
    ...(slotW !== null
      ? { slot: { width: slotW, height: numeric(drill![3]) ?? slotW } }
      : {}),
    ...ownDistances(node),
    removesUnusedLayers: removesUnusedLayers(node),
    chamfered:
      nonZero(node, "chamfer_ratio") && (child(node, "chamfer")?.length ?? 0) > 1,
    leavesAnchor:
      (node[3] === "custom" &&
        (child(node, "primitives") ?? []).some(
          (item) => Array.isArray(item) && !primitiveInAnchor(item, inside),
        )) ||
      (node[3] === "trapezoid" &&
        ((numeric(taper?.[1]) ?? 0) !== 0 || (numeric(taper?.[2]) ?? 0) !== 0)),
    anchorCircle,
  };
}

const NO_PAD_SOURCE: PadSource = {
  chamfered: false,
  clearance: false,
  maskMargin: 0,
  pasteMargin: 0,
  pasteRatio: 0,
  zoneConnection: false,
  removesUnusedLayers: false,
  leavesAnchor: false,
  anchorCircle: false,
};

interface FootprintSource {
  /** One entry per `(pad …)` node, in file order. */
  pads: PadSource[];
  /** The layers of drawings and areas that are copper of their own. */
  copperDrawings: string[];
  /** The layers of visible texts on copper. */
  copperTexts: string[];
  /** The layers of drawings and visible texts that open the mask or the stencil. */
  openingDrawings: string[];
  /** It has a rule area: an antenna's keep-out, for one. */
  keepout: boolean;
  /** The layers of curves and text boxes, which the parser does not read. */
  unreadDrawings: string[];
}

function isHidden(node: Node): boolean {
  const hide = child(node, "hide");
  return node.includes("hide") || (hide !== null && hide[1] !== "no");
}

/** What the pinned parser drops, or null when the text and the pads do not line up. */
function readFootprintSource(raw: ParsedKicadFootprint): FootprintSource | null {
  let tree: SExpr;
  try {
    tree = parseSexpr(raw.rawSource);
  } catch {
    return null;
  }
  if (!Array.isArray(tree)) return null;
  const nodes = tree.filter((n): n is Node => Array.isArray(n));
  const common = ownDistances(tree);
  const pads = nodes
    .filter((n) => n[0] === "pad")
    .map(readPadSource)
    .map((pad) => ({
      ...pad,
      clearance: pad.clearance || common.clearance,
      maskMargin: pad.maskMargin || common.maskMargin,
      pasteMargin: pad.pasteMargin || common.pasteMargin,
      pasteRatio: pad.pasteRatio || common.pasteRatio,
      zoneConnection: pad.zoneConnection || common.zoneConnection,
    }));
  if (pads.length !== raw.pads.length) return null;
  const copperDrawings: string[] = [];
  const copperTexts: string[] = [];
  const openingDrawings: string[] = [];
  const unreadDrawings: string[] = [];
  let keepout = false;
  for (const node of nodes) {
    const tag = String(node[0]);
    const text = tag === "property" || tag.startsWith("fp_text");
    if (!text && !tag.startsWith("fp_") && tag !== "zone") continue;
    if (text && isHidden(node)) continue;
    if (!text && child(node, "keepout") !== null) {
      keepout = true;
      continue;
    }
    const layers = readLayerNames(node);
    const copper = layers.filter((l) => l.endsWith(".Cu"));
    (text ? copperTexts : copperDrawings).push(...copper);
    openingDrawings.push(...layers.filter((l) => /\.(Mask|Paste)$/.test(l)));
    if ((tag === "fp_curve" || tag === "fp_text_box") && copper.length === 0)
      unreadDrawings.push(...layers);
  }
  return { pads, copperDrawings, copperTexts, openingDrawings, keepout, unreadDrawings };
}

/** `raw` with slotted drills restored. Coordinates and pad order are untouched. */
function withDrillSlots(
  raw: ParsedKicadFootprint,
  sources: readonly PadSource[] | null,
): KicadRawFootprint {
  if (!sources?.some((s) => s.slot)) return raw as KicadRawFootprint;
  return {
    ...raw,
    pads: raw.pads.map((pad, i) => {
      const slot = sources[i]!.slot;
      return slot
        ? {
            ...pad,
            drillDiameter: Math.min(slot.width, slot.height),
            drillSlot: slot,
          }
        : pad;
    }),
  };
}

// ── Pads ───────────────────────────────────────────────────────────────────

const ALL_COPPER = "*.Cu";
const BOTH_OUTER_COPPER = "F&B.Cu";

/** The single copper layer id a preview pad states, or null without copper. */
function copperLayerOf(pad: KicadRawPad, drilled: boolean): string | null {
  const copper = pad.layers.filter((l) => l.endsWith(".Cu"));
  if (copper.length === 0) return null;
  if (
    drilled ||
    copper.includes(ALL_COPPER) ||
    copper.includes(BOTH_OUTER_COPPER) ||
    (copper.includes("F.Cu") && copper.includes("B.Cu"))
  )
    return ALL_COPPER;
  return copper[0]!;
}

const PAD_SHAPES = new Set(["circle", "rect", "oval", "roundrect"]);

function padShape(
  pad: KicadRawPad,
  source: PadSource,
): FootprintPasteAperture["shape"] {
  if (pad.shape === "custom" && source.anchorCircle) return "circle";
  return PAD_SHAPES.has(pad.shape)
    ? (pad.shape as FootprintPasteAperture["shape"])
    : "rect";
}

function mirrorY(p: Pt): Pt {
  return { x: p.x === 0 ? 0 : p.x, y: p.y === 0 ? 0 : -p.y };
}

interface PadGeometry {
  shape: FootprintPasteAperture["shape"];
  centerMm: Pt;
  widthMm: number;
  heightMm: number;
  rotationDeg: number;
  roundrectRatio?: number;
}

function padGeometry(pad: KicadRawPad, source: PadSource): PadGeometry {
  const shape = padShape(pad, source);
  return {
    shape,
    centerMm: expectedCentreV1(pad),
    widthMm: pad.size.width,
    // A circle is a disc of its width for DRC, copper and Gerber alike.
    heightMm: shape === "circle" ? pad.size.width : pad.size.height,
    rotationDeg: norm360(pad.rotation),
    ...(pad.roundrectRatio !== undefined
      ? { roundrectRatio: pad.roundrectRatio }
      : {}),
  };
}

// In KiCad 7 a zero local override inherits from the next level.
function openingMargins(source: PadSource): OpeningMargins {
  return {
    ...(source.maskMargin ? { solderMaskExpansionMm: source.maskMargin } : {}),
    ...(source.pasteMargin ? { solderPasteExpansionMm: source.pasteMargin } : {}),
    ...(source.pasteRatio ? { solderPasteRatio: source.pasteRatio } : {}),
  };
}

function canonicalPad(
  pad: KicadRawPad,
  index: number,
  source: PadSource,
): CanonicalFootprintPad | null {
  const drilled = pad.drillDiameter !== undefined && pad.drillDiameter > 0;
  const copperLayer = copperLayerOf(pad, drilled);
  if (copperLayer === null && !drilled) return null;
  const number = pad.number.trim();
  const geometry = padGeometry(pad, source);
  const offset = pad.drillOffset;
  return {
    id: `${number || "?"}:${index}`,
    number,
    ...geometry,
    // A hole with no copper layer is its drill and nothing around it.
    ...(copperLayer === null
      ? {
          widthMm: pad.drillSlot?.width ?? pad.drillDiameter!,
          heightMm: pad.drillSlot?.height ?? pad.drillDiameter!,
        }
      : {}),
    ...(drilled ? { drillDiameterMm: pad.drillDiameter } : {}),
    ...(pad.drillSlot
      ? {
          drillSlotMm: {
            widthMm: pad.drillSlot.width,
            heightMm: pad.drillSlot.height,
          },
        }
      : {}),
    // KF1 §2: copper sits at `centerMm`, the hole at `centerMm + R(β)·offset`,
    // with offset = −N·(ox, oy) = (−ox, +oy) (KiCad `PAD::ShapePos`, pcbnew/pad.cpp).
    ...(drilled && offset && (offset.x !== 0 || offset.y !== 0)
      ? { drillOffsetMm: { x: offset.x === 0 ? 0 : -offset.x, y: offset.y } }
      : {}),
    ...(pad.type === "np_thru_hole" ? { plated: false as const } : {}),
    layer: copperLayer ?? ALL_COPPER,
    layers: [...pad.layers],
    ...openingMargins(source),
  };
}

function pasteAperturesOf(
  pad: KicadRawPad,
  source: PadSource,
): FootprintPasteAperture[] {
  const geometry = padGeometry(pad, source);
  return (["F.Paste", "B.Paste"] as const)
    .filter((l) => pad.layers.includes(l) || pad.layers.includes("*.Paste"))
    .map((layer) => ({ ...geometry, layer, ...openingMargins(source) }));
}

// ── Graphics and texts ─────────────────────────────────────────────────────

function strokeWidth(data: Record<string, unknown>): number | null {
  if (typeof data.width === "number") return data.width;
  if (!Array.isArray(data.stroke)) return null;
  const stroke = (data.stroke[0] === "width" ? [data.stroke] : data.stroke) as
    unknown[];
  for (const entry of stroke)
    if (Array.isArray(entry) && entry[0] === "width" && typeof entry[1] === "number")
      return entry[1];
  return null;
}

/** One graphic mirrored about the x axis (K → C, or back). */
function canonicalGraphic(g: PreviewGraphic): PreviewGraphic {
  switch (g.kind) {
    case "line":
      return { ...g, a: mirrorY(g.a), b: mirrorY(g.b) };
    case "rect":
      return { ...g, y: mirrorY({ x: 0, y: g.y + g.height }).y };
    case "circle":
      return { ...g, center: mirrorY(g.center) };
    case "arc3":
      return {
        ...g,
        start: mirrorY(g.start),
        mid: mirrorY(g.mid),
        end: mirrorY(g.end),
      };
    case "polyline":
      return { ...g, points: g.points.map(mirrorY) };
    case "bezier": {
      const [a, b, c, d] = g.points;
      return { ...g, points: [mirrorY(a), mirrorY(b), mirrorY(c), mirrorY(d)] };
    }
  }
}

/**
 * The package's own graphic and text mapping, one item at a time, so the stroke
 * width and fill it does not read (KiCad 7+ spells them `(stroke …)`, `(fill …)`)
 * can be put back on the item they belong to.
 */
function canonicalArtwork(raw: ParsedKicadFootprint): {
  graphics: PreviewGraphic[];
  labels: PreviewLabel[];
  warnings: PreviewWarning[];
} {
  const graphics: PreviewGraphic[] = [];
  const labels: PreviewLabel[] = [];
  const warnings: PreviewWarning[] = [];
  for (const drawing of raw.graphics) {
    // The package skips the curved edges of a polygon.
    const source =
      drawing.type === "poly"
        ? {
            ...drawing,
            data: {
              ...drawing.data,
              pts: rawPolyPoints(drawing.data).map((p) => ["xy", p.x, p.y]),
            },
          }
        : drawing;
    const single = buildFootprintPreviewFromParsed({
      ...raw,
      pads: [],
      graphics: [source],
      warnings: [],
    });
    warnings.push(...single.warnings);
    for (const label of single.labels)
      labels.push({ ...label, at: mirrorY(label.at) });
    const width = strokeWidth(source.data);
    const filled = source.data.fill === "solid" || source.data.fill === "yes";
    for (const graphic of single.graphics) {
      const canonical = canonicalGraphic(graphic);
      graphics.push({
        ...canonical,
        ...(width !== null ? { strokeWidthMm: width } : {}),
        ...(filled && "fill" in canonical ? { fill: "solid" } : {}),
      } as PreviewGraphic);
    }
    if (source.type === "poly" && rawPolyPoints(source.data).length === 0)
      warnings.push({
        code: "footprint_polygon_unsupported",
        message: `A polygon on ${source.layer} has no usable points and was skipped`,
      });
  }
  return { graphics, labels, warnings };
}

// ── The conversion ─────────────────────────────────────────────────────────

function padName(pad: KicadRawPad, index: number): string {
  return pad.number.trim() || `#${index + 1}`;
}

/** `message` once with all the names, or nothing when there are none. */
function nameList(
  names: readonly string[],
  message: (list: string) => string,
): string[] {
  if (names.length === 0) return [];
  const shown = names.slice(0, 8).join(", ");
  const rest = names.length > 8 ? ` and ${names.length - 8} more` : "";
  return [message(`${shown}${rest}`)];
}

function listWarning(
  code: string,
  names: readonly string[],
  message: (list: string) => string,
): PreviewWarning[] {
  return nameList(names, message).map((text) => ({ code, message: text }));
}

function kicadIntakeFrame(): FootprintFrameProvenance {
  return {
    frame: CANONICAL_FOOTPRINT_FRAME,
    origin: "kicad-converted",
    transformVersion: KICAD_INTAKE_TRANSFORM_VERSION,
    tool: KICAD_INTAKE_TOOL,
  };
}

export interface CanonicalKicadFootprint {
  preview: CanonicalFootprintModel;
  raw: KicadRawFootprint;
  /** Why this footprint cannot be imported without wrong copper or a lost hole. */
  blockers: string[];
}

/** Converts one parsed footprint to the canonical Y-up frame (transform version 1). */
export function canonicalKicadFootprint(
  parsed: ParsedKicadFootprint,
): CanonicalKicadFootprint {
  const source = readFootprintSource(parsed);
  const sources = source?.pads ?? null;
  const raw = withDrillSlots(parsed, sources);
  const pads: CanonicalFootprintPad[] = [];
  const pasteApertures: FootprintPasteAperture[] = [];
  const named = {
    noHole: [] as string[],
    lostCopper: [] as string[],
    stencilShape: [] as string[],
    chamfer: [] as string[],
    clearance: [] as string[],
    zoneConnection: [] as string[],
    unusedLayers: [] as string[],
    maskOnly: [] as string[],
    wideOpening: [] as string[],
    holePaste: [] as string[],
    circle: [] as string[],
  };
  // Stored footprints are converted in spite of the blocker, so the loss of
  // copper stays on record: the manufacturing export refuses on this code.
  const degraded: PreviewWarning[] = [];
  raw.pads.forEach((pad, index) => {
    const padSource = sources?.[index] ?? NO_PAD_SOURCE;
    const name = padName(pad, index);
    const through = pad.type === "thru_hole" || pad.type === "np_thru_hole";
    if (through && !(pad.drillDiameter !== undefined && pad.drillDiameter > 0))
      named.noHole.push(name);
    if (padSource.leavesAnchor) {
      const isCopper = pad.layers.some((l) => l.endsWith(".Cu"));
      (isCopper ? named.lostCopper : named.stencilShape).push(name);
      if (isCopper) {
        degraded.push({
          code: "footprint_pad_shape_degraded",
          message: `Pad ${name} shape '${pad.shape}' rendered as ${padShape(pad, padSource)}`,
        });
      }
    }
    if (padSource.chamfered) named.chamfer.push(name);
    if (padSource.clearance) named.clearance.push(name);
    if (padSource.zoneConnection) named.zoneConnection.push(name);
    if (padSource.removesUnusedLayers) named.unusedLayers.push(name);
    if (pad.shape === "circle" && pad.size.height !== pad.size.width)
      named.circle.push(name);
    const reaches = (kind: string) => pad.layers.some((l) => l.endsWith(`.${kind}`));
    if (through && reaches("Paste")) named.holePaste.push(name);
    const converted = canonicalPad(pad, index, padSource);
    if (converted) {
      pads.push(converted);
      if (!reaches("Cu") && reaches("Mask") && converted.widthMm < pad.size.width)
        named.wideOpening.push(name);
      return;
    }
    const paste = pasteAperturesOf(pad, padSource);
    if (paste.length > 0) pasteApertures.push(...paste);
    else named.maskOnly.push(name);
  });

  const artwork = canonicalArtwork(raw as ParsedKicadFootprint);
  const model = buildFootprintRenderModel({
    name: raw.name,
    pads,
    graphics: artwork.graphics,
    labels: artwork.labels,
    warnings: [
      ...raw.warnings,
      ...artwork.warnings,
      ...degraded,
      ...listWarning(
        "footprint_pad_chamfer_unsupported",
        named.chamfer,
        (l) => `Chamfered corners are imported as rounded corners (pad ${l})`,
      ),
      ...listWarning(
        "footprint_pad_clearance_unsupported",
        named.clearance,
        (l) => `The pad's own clearance is not imported (pad ${l})`,
      ),
      ...listWarning(
        "footprint_pad_zone_connection_unsupported",
        named.zoneConnection,
        (l) => `The pad's own way to join a copper area (solid, thermal or none) is not imported (pad ${l})`,
      ),
      ...listWarning(
        "footprint_pad_unused_layers_kept",
        named.unusedLayers,
        (l) => `KiCad leaves out this pad's copper ring on layers where nothing joins it; here every layer has it (pad ${l})`,
      ),
      ...listWarning(
        "footprint_drawing_unsupported",
        [...new Set(source?.unreadDrawings)],
        (l) => `Curves and text boxes are not imported (${l})`,
      ),
      ...listWarning(
        "footprint_mask_opening_unsupported",
        named.maskOnly,
        (l) => `A mask opening without copper is not imported (pad ${l})`,
      ),
      ...listWarning(
        "footprint_hole_mask_opening_unsupported",
        named.wideOpening,
        (l) => `The mask opens only over the hole, not around it as in KiCad (pad ${l})`,
      ),
      ...listWarning(
        "footprint_hole_paste_unsupported",
        named.holePaste,
        (l) => `Solder paste over a hole is not imported (pad ${l})`,
      ),
      ...listWarning(
        "footprint_opening_drawing_unsupported",
        [...new Set(source?.openingDrawings)],
        (l) => `Openings drawn in the solder mask or the stencil are not imported; a pad that has no other opening stays covered (${l})`,
      ),
      ...listWarning(
        "footprint_stencil_shape_simplified",
        named.stencilShape,
        (l) => `A custom stencil opening is imported as a plain shape (pad ${l})`,
      ),
      ...listWarning(
        "footprint_copper_text_unsupported",
        [...new Set(source?.copperTexts)],
        (l) => `Text on a copper layer is not imported (${l})`,
      ),
      ...(source?.keepout
        ? [
            {
              code: "footprint_keepout_unsupported",
              message: "The footprint's own keep-out area is not imported, draw it on the board",
            },
          ]
        : []),
      ...listWarning(
        "footprint_pad_circle_size_normalized",
        named.circle,
        (l) => `A circular pad with two sizes is imported as a circle (pad ${l})`,
      ),
    ],
  });
  return {
    preview: {
      ...model,
      pads,
      ...(pasteApertures.length > 0 ? { pasteApertures } : {}),
      frame: kicadIntakeFrame(),
    },
    raw,
    blockers: [
      ...(source === null && raw.pads.length > 0
        ? ["the details of its pads can't be read"]
        : []),
      ...nameList(named.noHole, (l) => `pad ${l} is a through-hole pad without a drill size, so its hole would be missing`),
      ...nameList(named.lostCopper, (l) => `pad ${l} has a custom copper shape, and the part outside its basic shape would be lost`),
      ...nameList([...new Set(source?.copperDrawings)], (l) => `it has drawings on a copper layer (${l}), and that copper would be lost`),
    ],
  };
}

/**
 * The same conversion for a stored Y-down model whose KiCad text is gone: only
 * positions change. Used for library rows, never for a freshly parsed file.
 */
export function mirrorStoredFootprintModel(
  model: FootprintRenderModel,
): CanonicalFootprintModel {
  const mirrored = buildFootprintRenderModel({
    name: model.name,
    pads: model.pads.map((pad) => ({ ...pad, centerMm: mirrorY(pad.centerMm) })),
    graphics: model.graphics.map(canonicalGraphic),
    labels: model.labels.map((label) => ({ ...label, at: mirrorY(label.at) })),
    warnings: model.warnings,
  });
  return { ...mirrored, frame: kicadIntakeFrame() } as CanonicalFootprintModel;
}

/** `parseImportBundle` output with every footprint in the canonical frame. */
export function canonicalizeImportBundle(
  bundle: ParsedImportBundle,
): ParsedImportBundle & { footprintBlockers: Record<string, string[]> } {
  const footprintBlockers: Record<string, string[]> = {};
  if (installedKicadTransformVersion() !== null) {
    for (const [id, parsed] of Object.entries(bundle.raw.footprintById))
      footprintBlockers[id] = canonicalKicadFootprint(parsed).blockers;
    return { ...bundle, footprintBlockers };
  }
  const footprintById: Record<string, ParsedKicadFootprint> = {};
  const footprintByName: Record<string, ParsedKicadFootprint> = {};
  const replaced = new Map<string, PreviewWarning[]>();
  const normalizedFootprints = bundle.normalizedFootprints.map((footprint) => {
    const parsed = bundle.raw.footprintById[footprint.id];
    if (!parsed) return footprint;
    const { preview, raw, blockers } = canonicalKicadFootprint(parsed);
    footprintById[footprint.id] = raw;
    footprintByName[raw.name] = raw;
    footprintBlockers[footprint.id] = blockers;
    const warnings = preview.warnings.map(({ code, message }) => ({
      code,
      message,
    }));
    replaced.set(footprint.id, warnings);
    return {
      ...footprint,
      padCount: preview.pads.length,
      warnings,
      preview,
    };
  });
  return {
    ...bundle,
    normalizedFootprints,
    warnings: [
      ...normalizedFootprints.flatMap((footprint) =>
        (replaced.get(footprint.id) ?? []).map((warning) => ({
          scope: "footprint" as const,
          itemId: footprint.id,
          itemName: footprint.name,
          ...warning,
        })),
      ),
      // Everything else the package reported: symbols and 3D models.
      ...bundle.warnings.filter(
        (w) =>
          w.scope !== "footprint" ||
          !replaced.has(w.itemId) ||
          w.code.startsWith("model3d_"),
      ),
    ],
    raw: { ...bundle.raw, footprintById, footprintByName },
    footprintBlockers,
  };
}
