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
import type { FootprintPasteAperture } from "../../../../shared/rendering/pcb/artwork/pad-openings";
import { rawPolyPoints } from "../../../../shared/pcb-geometry/raw-graphics";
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
export interface CanonicalFootprintPad extends FootprintRenderSourcePad {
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
  maskMargin: boolean;
  pasteMargin: boolean;
  /** Custom copper outside the anchor, or a tapered trapezoid. */
  extraCopper: boolean;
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

const COPPER_EPS_MM = 1e-6;

/** True when a custom primitive reaches outside the anchor's bounding box. */
function primitivesLeaveAnchor(primitives: Node, w: number, h: number): boolean {
  const outside = (p: Pt | null, pad: number): boolean =>
    p === null ||
    Math.abs(p.x) + pad > w / 2 + COPPER_EPS_MM ||
    Math.abs(p.y) + pad > h / 2 + COPPER_EPS_MM;
  for (const item of primitives) {
    if (!Array.isArray(item)) continue;
    const half = (numeric(child(item, "width")?.[1]) ?? 0) / 2;
    switch (item[0]) {
      case "gr_poly":
        for (const xy of child(item, "pts") ?? [])
          if (Array.isArray(xy) && outside(point(xy), half)) return true;
        break;
      case "gr_circle": {
        const c = point(child(item, "center"));
        const e = point(child(item, "end"));
        const r = c && e ? Math.hypot(e.x - c.x, e.y - c.y) : Infinity;
        if (outside(c, half + r)) return true;
        break;
      }
      case "gr_line":
      case "gr_rect":
        if (
          outside(point(child(item, "start")), half) ||
          outside(point(child(item, "end")), half)
        )
          return true;
        break;
      // An arc or a curve can bulge past its defining points: not provable here.
      case "gr_arc":
      case "gr_curve":
      case "gr_bbox":
        return true;
      default:
        break;
    }
  }
  return false;
}

function readPadSource(node: Node): PadSource {
  const drill = child(node, "drill");
  const size = child(node, "size");
  const w = numeric(size?.[1]) ?? 0;
  const h = numeric(size?.[2]) ?? w;
  const slotW = drill?.[1] === "oval" ? numeric(drill[2]) : null;
  const primitives = child(node, "primitives");
  const taper = child(node, "rect_delta");
  const nonZero = (tag: string): boolean =>
    (numeric(child(node, tag)?.[1]) ?? 0) !== 0;
  return {
    ...(slotW !== null
      ? { slot: { width: slotW, height: numeric(drill![3]) ?? slotW } }
      : {}),
    chamfered:
      nonZero("chamfer_ratio") && (child(node, "chamfer")?.length ?? 0) > 1,
    maskMargin: nonZero("solder_mask_margin"),
    pasteMargin:
      nonZero("solder_paste_margin") || nonZero("solder_paste_margin_ratio"),
    extraCopper:
      (node[3] === "custom" &&
        primitives !== null &&
        primitivesLeaveAnchor(primitives, w, h)) ||
      (node[3] === "trapezoid" &&
        ((numeric(taper?.[1]) ?? 0) !== 0 || (numeric(taper?.[2]) ?? 0) !== 0)),
    anchorCircle: child(child(node, "options") ?? [], "anchor")?.[1] === "circle",
  };
}

const NO_PAD_SOURCE: PadSource = {
  chamfered: false,
  maskMargin: false,
  pasteMargin: false,
  extraCopper: false,
  anchorCircle: false,
};

/** One entry per `(pad …)` node in file order, or null when they do not line up. */
function readPadSources(raw: ParsedKicadFootprint): PadSource[] | null {
  try {
    const tree = parseSexpr(raw.rawSource);
    if (!Array.isArray(tree)) return null;
    const nodes = tree.filter(
      (n): n is Node => Array.isArray(n) && n[0] === "pad",
    );
    return nodes.length === raw.pads.length ? nodes.map(readPadSource) : null;
  } catch {
    return null;
  }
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
  };
}

function pasteAperturesOf(
  pad: KicadRawPad,
  source: PadSource,
): FootprintPasteAperture[] {
  const geometry = padGeometry(pad, source);
  return (["F.Paste", "B.Paste"] as const)
    .filter((l) => pad.layers.includes(l) || pad.layers.includes("*.Paste"))
    .map((layer) => ({ ...geometry, layer }));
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
  for (const source of raw.graphics) {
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

function listWarning(
  code: string,
  names: readonly string[],
  message: (list: string) => string,
): PreviewWarning[] {
  if (names.length === 0) return [];
  const shown = names.slice(0, 8).join(", ");
  const rest = names.length > 8 ? ` and ${names.length - 8} more` : "";
  return [{ code, message: message(`${shown}${rest}`) }];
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
  const sources = readPadSources(parsed);
  const raw = withDrillSlots(parsed, sources);
  const pads: CanonicalFootprintPad[] = [];
  const pasteApertures: FootprintPasteAperture[] = [];
  const named = {
    noHole: [] as string[],
    extraCopper: [] as string[],
    chamfer: [] as string[],
    maskMargin: [] as string[],
    pasteMargin: [] as string[],
    maskOnly: [] as string[],
    circle: [] as string[],
  };
  raw.pads.forEach((pad, index) => {
    const source = sources?.[index] ?? NO_PAD_SOURCE;
    const name = padName(pad, index);
    const through = pad.type === "thru_hole" || pad.type === "np_thru_hole";
    if (through && !(pad.drillDiameter !== undefined && pad.drillDiameter > 0))
      named.noHole.push(name);
    if (source.extraCopper) named.extraCopper.push(name);
    if (source.chamfered) named.chamfer.push(name);
    if (source.maskMargin) named.maskMargin.push(name);
    if (source.pasteMargin) named.pasteMargin.push(name);
    if (pad.shape === "circle" && pad.size.height !== pad.size.width)
      named.circle.push(name);
    const converted = canonicalPad(pad, index, source);
    if (converted) {
      pads.push(converted);
      return;
    }
    const paste = pasteAperturesOf(pad, source);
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
      ...listWarning(
        "footprint_pad_chamfer_unsupported",
        named.chamfer,
        (l) => `Chamfered corners are imported as rounded corners (pad ${l})`,
      ),
      ...listWarning(
        "footprint_pad_mask_margin_unsupported",
        named.maskMargin,
        (l) => `The pad's own solder mask margin is not imported (pad ${l})`,
      ),
      ...listWarning(
        "footprint_pad_paste_margin_unsupported",
        named.pasteMargin,
        (l) => `The pad's own solder paste margin is not imported (pad ${l})`,
      ),
      ...listWarning(
        "footprint_mask_opening_unsupported",
        named.maskOnly,
        (l) => `A mask opening without copper is not imported (pad ${l})`,
      ),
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
      ...listWarning("", named.noHole, (l) => `pad ${l} is a through-hole pad without a drill size`),
      ...listWarning("", named.extraCopper, (l) => `pad ${l} has a custom copper shape`),
    ].map((w) => w.message),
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
  if (installedKicadTransformVersion() !== null)
    return { ...bundle, footprintBlockers };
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
