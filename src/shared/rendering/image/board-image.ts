/**
 * A PNG of the board for an agent that looks at its layout. Every shape comes
 * from the builders the manufacturing output and the DRC use, so the picture
 * shows the copper, silk, mask and holes the board is made with.
 */
import {
  copperLayersForCount,
  isCopperLayerId,
  type DesignerPcbProjection,
  type PcbCopperLayerId,
  type PcbLayerId,
  type PcbPlacedPart,
  type PcbPointMm,
} from "../../../sdks/designer";
import {
  collectKeepouts,
  type EffectiveKeepout,
} from "../../pcb-areas/copper-zones";
import { zonePourNets } from "../../pcb-areas/pour-params";
import {
  buildCopperRecords,
  type PadCopperRecord,
  type ViaCopperRecord,
} from "../../pcb-connectivity/copper-records";
import { placementCourtyardRegionsMm } from "../../pcb-geometry/courtyard-rings";
import {
  flattenCutout,
  flattenOutline,
} from "../../pcb-geometry/outline-geometry";
import {
  collectUnresolvedFootprints,
  formatUnresolvedFootprintSummary,
} from "../../pcb-geometry/unresolved-footprints";
import { buildProjectionPours } from "../copper-fill/projection-pours";
import { apertureShapeRing } from "../pcb/artwork/aperture-shape";
import {
  buildMaskOpenings,
  buildPadShapeIndex,
} from "../pcb/artwork/mask-artwork";
import { buildSilkArtwork, type SilkSource } from "../pcb/artwork/silk-artwork";
import { isRefdesLabel } from "../pcb/footprint-labels";
import { collectDrills } from "../pcb/pcb-drills";
import {
  drawRasterText,
  rasterTextWidth,
  type Rgb,
} from "../raster";
import {
  areasOverlap,
  AreaBuilder,
  checkedArea,
  checkedLongestEdge,
  colorHex,
  commonArea,
  counted,
  encoded,
  growArea,
  ImagePlot,
  isBoxInside,
  isDrawableArea,
  isFiniteArea,
  LabelSpace,
  mixColor,
  RenderImageError,
  type DrawnImage,
  type ImageAreaMm,
  type ImageLegendEntry,
  type ImageMarker,
  type ImageTheme,
  type RenderedImage,
} from "./image-frame";

export type BoardImageLayer =
  | PcbCopperLayerId
  | Extract<
      PcbLayerId,
      | "F.SilkS"
      | "B.SilkS"
      | "F.Mask"
      | "B.Mask"
      | "F.CrtYd"
      | "B.CrtYd"
      | "Edge.Cuts"
      | "Drill"
    >;

export interface BoardImageOptions {
  /** `bottom` is mirrored, as if the board were turned over. Default `top`. */
  side?: "top" | "bottom";
  /** Default: all copper, the silkscreen of the viewed side, edge and drills. */
  layers?: readonly BoardImageLayer[];
  /** Window in board millimetres; default is everything on the board. */
  areaMm?: ImageAreaMm;
  longestEdgePx?: number;
  /** Everything that belongs to none of these is dimmed. */
  highlight?: {
    /** Net ids or net names. */
    nets?: readonly string[];
    references?: readonly string[];
  };
  /** Each default `true`. */
  ratsnest?: boolean;
  zones?: boolean;
  references?: boolean;
  padNumbers?: boolean;
  netNames?: boolean;
  grid?: boolean;
  markers?: readonly ImageMarker[];
}

const THEME: ImageTheme = {
  border: 0x0a0d11,
  text: 0xd5dbe3,
  frameLine: 0x55606e,
  grid: 0xffffff,
  gridAlpha: 0.13,
};
const SUBSTRATE: Rgb = 0x18211f;
const HOLE: Rgb = 0x040506;
const HOLE_RIM: Rgb = 0x9aa5b1;
const EDGE: Rgb = 0xf2d23c;
const THROUGH_PAD: Rgb = 0xcfae52;
const VIA: Rgb = 0xb9c0c8;
const PARTIAL_VIA: Rgb = 0x9a6bff;
const SILK = { top: 0xf2f0e6, bottom: 0xa9e4ea } as const;
const MASK: Rgb = 0x3fd6a0;
const COURTYARD: Rgb = 0xc78bf0;
const UNROUTED: Rgb = 0x8dff5a;
const KEEPOUT: Rgb = 0xff7ac6;
const NO_FOOTPRINT: Rgb = 0xff8a3c;
const LABEL: Rgb = 0xffffff;
const HALO: Rgb = 0x05070a;
const PAD_TEXT: Rgb = 0x0b0b0b;

/** Shared out when more than two layers have zones, so none is buried. */
const ZONE_ALPHA = 0.4;
/** How much of its colour an item keeps beside a highlighted one. */
const DIM_KEEP = 0.2;

const COPPER_COLORS: Partial<Record<PcbCopperLayerId, Rgb>> = {
  "F.Cu": 0xe2463d,
  "B.Cu": 0x4587f5,
  "In1.Cu": 0xe08a1e,
  "In2.Cu": 0x1fb58f,
};

function copperColor(layer: PcbCopperLayerId): Rgb {
  const fixed = COPPER_COLORS[layer];
  if (fixed !== undefined) return fixed;
  // Golden-angle steps keep neighbouring inner layers far apart in hue.
  return hueColor(Number(/\d+/.exec(layer)?.[0] ?? 0) * 137.508);
}

function hueColor(hue: number): Rgb {
  let color = 0;
  for (const [offset, shift] of [
    [0, 16],
    [8, 8],
    [4, 0],
  ] as const) {
    const k = (offset + hue / 30) % 12;
    const level = 0.6 - 0.26 * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    color |= Math.round(level * 255) << shift;
  }
  return color;
}

function padColor(record: PadCopperRecord, layer: PcbCopperLayerId): Rgb {
  return record.resolvedLayers.length > 1
    ? THROUGH_PAD
    : mixColor(copperColor(layer), 0xffffff, 0.42);
}

/** The finest text an agent can still read, and the size it is drawn at. */
const MIN_TEXT_PX = 8;
const MAX_REFERENCE_PX = 15;
/** Between the two lines on a pad. */
const LINE_GAP_PX = 3;
/** Silkscreen text below this is noise at the picture's scale. */
const MIN_SILK_TEXT_PX = 5;

const KEEPOUT_HATCH_PX = 16;
/** Half the side of the cross at a part without anything to draw. */
const CROSS_PX = 7;

interface Highlight {
  netIds: ReadonlySet<string>;
  placementIds: ReadonlySet<string>;
}

function resolveHighlight(
  projection: DesignerPcbProjection,
  highlight: BoardImageOptions["highlight"],
): Highlight | null {
  const nets = highlight?.nets ?? [];
  const references = highlight?.references ?? [];
  if (nets.length === 0 && references.length === 0) return null;
  const netIds = new Set<string>();
  for (const net of nets) {
    const ids = Object.entries(projection.netNames)
      .filter(([id, name]) => id === net || name === net)
      .map(([id]) => id);
    if (ids.length === 0) {
      throw new RenderImageError(`There is no net "${net}" on this board.`);
    }
    for (const id of ids) netIds.add(id);
  }
  const placementIds = new Set<string>();
  for (const reference of references) {
    const found = projection.placements.filter(
      (p) => p.reference === reference,
    );
    if (found.length === 0) {
      throw new RenderImageError(
        `There is no part "${reference}" on this board.`,
      );
    }
    for (const p of found) placementIds.add(p.id);
  }
  return { netIds, placementIds };
}

function resolveLayers(
  projection: DesignerPcbProjection,
  requested: readonly BoardImageLayer[] | undefined,
  side: "top" | "bottom",
): Set<BoardImageLayer> {
  const copper = copperLayersForCount(projection.board.layerCount);
  if (!requested) {
    return new Set<BoardImageLayer>([
      ...copper,
      side === "top" ? "F.SilkS" : "B.SilkS",
      "Edge.Cuts",
      "Drill",
    ]);
  }
  const known = new Set<BoardImageLayer>([
    ...copper,
    "F.SilkS",
    "B.SilkS",
    "F.Mask",
    "B.Mask",
    "F.CrtYd",
    "B.CrtYd",
    "Edge.Cuts",
    "Drill",
  ]);
  for (const layer of requested) {
    if (!known.has(layer)) {
      throw new RenderImageError(
        `Layer "${layer}" cannot be drawn on this board. Known layers: ${[...known].join(", ")}.`,
      );
    }
  }
  return new Set(requested);
}

function netPlacementId(record: PadCopperRecord): string | null {
  return record.anchor.kind === "pad" ? record.anchor.placementId : null;
}

/** The text height (mm) of a silk stroke that is text, else `null`. */
function silkTextSizes(
  projection: DesignerPcbProjection,
): (source: SilkSource) => number | null {
  const byLabel = new Map<string, number>();
  for (const placement of projection.placements) {
    for (const label of placement.footprint.preview?.labels ?? []) {
      byLabel.set(`${placement.id}|${label.id}`, label.fontSizeMm);
    }
  }
  const byText = new Map(
    projection.overlayTexts.map((text) => [text.id, text.fontSizeMm]),
  );
  return (source) => {
    if (source.kind === "overlayText") return byText.get(source.textId) ?? null;
    if (source.kind === "placement" && "labelId" in source) {
      return byLabel.get(`${source.placementId}|${source.labelId}`) ?? null;
    }
    return null;
  };
}

function boundsArea(bounds: {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}): ImageAreaMm {
  return {
    minXMm: bounds.minX,
    minYMm: bounds.minY,
    maxXMm: bounds.maxX,
    maxYMm: bounds.maxY,
  };
}

/** What a keepout forbids, such as "no tracks, vias". */
function keepoutRule({ restrictions }: EffectiveKeepout): string {
  const names = [
    [restrictions.tracks, "tracks"],
    [restrictions.vias, "vias"],
    [restrictions.pads, "pads"],
    [restrictions.copperPour, "fill"],
    [restrictions.footprints, "parts"],
  ] as const;
  const forbidden = names.filter(([on]) => on).map(([, name]) => name);
  return forbidden.length > 0 ? `no ${forbidden.join(", ")}` : "no effect";
}

/** The name of the layers, and the rule when there is room, inside each. */
function labelKeepouts(
  plot: ImagePlot,
  keepouts: readonly EffectiveKeepout[],
  color: Rgb,
): number {
  const sizePx = MIN_TEXT_PX + 2;
  let skipped = 0;
  for (const keepout of keepouts) {
    const spots = plot.spotsInside(keepout.pointsMm);
    if (spots.length === 0) continue;
    const on = keepout.layers.join(" ");
    const rule = keepoutRule(keepout);
    const texts = [`KEEPOUT ${on}: ${rule}`, `${on}: ${rule}`, `KEEPOUT ${on}`];
    const drawn = texts.some((text) =>
      [LabelSpace.TEXT | LabelSpace.SHAPE, LabelSpace.TEXT].some((avoid) =>
        spots.some(
          ({ x, y, widthPx }) =>
            widthPx > rasterTextWidth(text, sizePx) + 8 &&
            plot.tryText(text, x, y, { sizePx, color, halo: HALO, avoid }),
        ),
      ),
    );
    if (!drawn) skipped += 1;
  }
  return skipped;
}

/**
 * Synchronous. Filling the zones costs the most by far: a quarter of a second
 * for 100 parts with three planes, over ten seconds for 2000 parts. Only the
 * zones of the requested layers are filled, and further pictures of the same
 * board reuse the fills; `zones: false` avoids them.
 */
export function renderBoardImage(
  projection: DesignerPcbProjection,
  options: BoardImageOptions = {},
): RenderedImage {
  return encoded(drawBoardImage(projection, options));
}

export function drawBoardImage(
  projection: DesignerPcbProjection,
  options: BoardImageOptions = {},
): DrawnImage {
  const side = options.side ?? "top";
  const longestEdgePx = checkedLongestEdge(options.longestEdgePx);
  const layers = resolveLayers(projection, options.layers, side);
  const highlight = resolveHighlight(projection, options.highlight);
  const { board } = projection;
  const omitted: string[] = [];

  const records = buildCopperRecords({
    layerCount: board.layerCount,
    placements: projection.placements,
    padNetIds: new Map(Object.entries(projection.padNets ?? {})),
    freePads: projection.freePads,
    traces: projection.traces,
    vias: projection.vias,
  });
  const silk = buildSilkArtwork(projection);
  const outline = flattenOutline(board.outline);
  const cutouts = (board.cutouts ?? []).map((c) => flattenCutout(c.shape));
  const drills = collectDrills(
    projection.vias,
    projection.placements,
    projection.freeHoles,
    projection.freePads,
  );

  // -------------------------------------------------------------- window

  const outlineArea = new AreaBuilder();
  for (const p of outline) outlineArea.add(p.x, p.y);
  const partAreas = partExtents(
    projection.placements,
    records.pads,
    silk.strokes,
  );
  // A part with nothing to draw is still on the board: it gets a cross.
  const crossed: PcbPlacedPart[] = [];
  const unplaceable: string[] = [];
  for (const part of projection.placements) {
    if (partAreas.has(part.id)) continue;
    const { x, y } = part.positionMm;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      unplaceable.push(part.reference);
      continue;
    }
    crossed.push(part);
    partAreas.set(part.id, { minXMm: x, minYMm: y, maxXMm: x, maxYMm: y });
  }
  if (unplaceable.length > 0) {
    omitted.push(
      `${counted(unplaceable.length, "part")} without a usable position not drawn: ${unplaceable.join(", ")}.`,
    );
  }
  let requested: ImageAreaMm;
  if (options.areaMm) {
    requested = checkedArea(options.areaMm);
  } else {
    const everything = new AreaBuilder();
    for (const p of outline) everything.add(p.x, p.y);
    for (const area of partAreas.values()) everything.addArea(area);
    for (const item of [...records.pads, ...records.vias, ...records.traces]) {
      everything.addArea(boundsArea(item.bounds));
    }
    for (const { centerMm, radiusMm, slot } of drills) {
      const ends = slot ? [slot.a, slot.b] : [centerMm];
      const reach = slot ? slot.widthMm / 2 : radiusMm;
      for (const { x, y } of ends) {
        everything.add(x - reach, y - reach);
        everything.add(x + reach, y + reach);
      }
    }
    for (const points of [
      ...silk.strokes.map((stroke) => stroke.pointsMm),
      ...silk.regions.map((region) => region.ring),
    ]) {
      for (const p of points) everything.add(p.x, p.y);
    }
    const content = everything.build() ?? {
      minXMm: -5,
      minYMm: -5,
      maxXMm: 5,
      maxYMm: 5,
    };
    const wanted = isDrawableArea(content)
      ? content
      : (outlineArea.build() ?? content);
    const span = Math.max(
      wanted.maxXMm - wanted.minXMm,
      wanted.maxYMm - wanted.minYMm,
    );
    requested = checkedArea(growArea(wanted, Math.max(0.5, span * 0.02)));
  }

  // -------------------------------------------------- layers in view order

  const copper = copperLayersForCount(board.layerCount).filter((l) =>
    layers.has(l),
  );
  const farToNear = side === "top" ? [...copper].reverse() : copper;
  const facing = farToNear.at(-1);
  const farOuter: PcbCopperLayerId = side === "top" ? "B.Cu" : "F.Cu";
  /** The side whose parts are labelled: the far one only when drawn alone. */
  const labelledSide: PcbCopperLayerId =
    facing === farOuter ? farOuter : side === "top" ? "F.Cu" : "B.Cu";

  const zonesDrawn =
    options.zones !== false && projection.zones.some((zone) => zone.enabled);
  const pours = (zonesDrawn ? copper : []).flatMap((layer) =>
    buildProjectionPours(
      { ...projection, padNets: projection.padNets ?? {} },
      { nets: zonePourNets(board, projection.netNames), records, layer },
    ),
  );
  const keepouts = collectKeepouts({
    keepouts: projection.keepouts,
    layerCount: board.layerCount,
  }).keepouts.filter((keepout) => keepout.layers.some((l) => layers.has(l)));
  for (const { zone, result } of pours) {
    if (result.status === "failed") {
      omitted.push(
        `The fill of zone ${zone.id} on ${zone.layer} could not be computed: ${result.reason}`,
      );
    }
  }
  // Composite once per net so same-net overlaps never darken. Stable
  // ordering keeps the legend and the fill in agreement across highlights.
  const planeGroups = new Map(copper.map((layer) => {
    const onLayer = pours.filter(({ zone }) => zone.layer === layer);
    const groups = new Map<string | null, typeof onLayer>();
    for (const pour of onLayer) {
      const key = pour.zone.netId ?? null;
      const group = groups.get(key) ?? [];
      group.push(pour);
      groups.set(key, group);
    }
    const planes = [...groups.keys()].sort().map((netId, index) => ({
      netId, pours: groups.get(netId)!,
      color: index === 0 ? copperColor(layer) : hueColor(137.508 * index),
    }));
    return [layer, planes] as const;
  }));
  const zoneLayers = new Set(pours.map((pour) => pour.zone.layer)).size;
  const zoneAlpha = ZONE_ALPHA * Math.min(1, 2 / Math.max(1, zoneLayers));
  const ratsnest = options.ratsnest === false ? [] : projection.ratsnest;
  const markers = options.markers ?? [];

  const isPartial = (via: ViaCopperRecord): boolean =>
    via.span.length < board.layerCount;

  // -------------------------------------------------------------- legend

  const legend: ImageLegendEntry[] = [];
  const legendAdd = (label: string, color: Rgb): void => {
    legend.push({ label, color: colorHex(color) });
  };
  for (const layer of [...farToNear].reverse()) {
    legendAdd(layer, copperColor(layer));
    for (const { netId, color } of planeGroups.get(layer) ?? []) {
      legendAdd(
        `${layer} zone ${projection.netNames[netId ?? ""] ?? "no net"}`,
        mixColor(SUBSTRATE, color, zoneAlpha),
      );
    }
    const pad = records.pads.find(
      (p) => p.resolvedLayers.length === 1 && p.resolvedLayers[0] === layer,
    );
    if (pad) legendAdd(`${layer} pad`, padColor(pad, layer));
  }
  if (records.pads.some((p) => p.resolvedLayers.length > 1)) {
    legendAdd("through-hole pad", THROUGH_PAD);
  }
  if (records.vias.some((v) => !isPartial(v))) legendAdd("via", VIA);
  if (records.vias.some(isPartial)) {
    legendAdd("blind or buried via", PARTIAL_VIA);
  }
  for (const face of ["top", "bottom"] as const) {
    if (layers.has(face === "top" ? "F.SilkS" : "B.SilkS")) {
      legendAdd(`${face} silkscreen`, SILK[face]);
    }
  }
  if (layers.has("F.Mask") || layers.has("B.Mask")) {
    legendAdd("mask opening", MASK);
  }
  if (layers.has("F.CrtYd") || layers.has("B.CrtYd")) {
    legendAdd("courtyard", COURTYARD);
  }
  if (layers.has("Edge.Cuts")) legendAdd("board edge", EDGE);
  if (keepouts.length > 0) {
    const rules = new Set(keepouts.map(keepoutRule));
    legendAdd(
      `keepout: ${rules.size === 1 ? [...rules][0] : "rules differ"}`,
      KEEPOUT,
    );
  }
  if (crossed.length > 0) {
    legendAdd("part without footprint (cross)", NO_FOOTPRINT);
  }
  if (ratsnest.length > 0) legendAdd("not routed yet (dashed)", UNROUTED);

  const plot = new ImagePlot(requested, longestEdgePx, {
    mirrored: side === "bottom",
    title: side === "top" ? "TOP VIEW" : "BOTTOM VIEW, MIRRORED",
    legend,
    theme: THEME,
  });
  const { canvas, area } = plot;
  // Bounds that are not numbers pass: the shape itself is then refused, and
  // counted as such.
  const visible = (a: ImageAreaMm): boolean =>
    areasOverlap(a, area) || !isFiniteArea(a);

  // ------------------------------------------------------------- drawing

  const isLit = (
    netId: string | null,
    placementId: string | null = null,
  ): boolean =>
    !highlight ||
    (netId !== null && highlight.netIds.has(netId)) ||
    (placementId !== null && highlight.placementIds.has(placementId));
  const shade = (color: Rgb, lit: boolean): Rgb =>
    lit ? color : mixColor(SUBSTRATE, color, DIM_KEEP);

  plot.addRing(outline);
  canvas.fill(SUBSTRATE, 1, "evenodd");
  // One by one: cutouts may overlap each other and the board's edge.
  for (const ring of cutouts) {
    plot.addRing(ring);
    canvas.fill(THEME.border);
  }
  if (options.grid !== false) plot.drawGrid();

  const passes = highlight ? [false, true] : [true];
  // Zones lie under all other copper, so that a track keeps one colour whether
  // or not another layer's plane covers it.
  for (const layer of farToNear) {
    for (const lit of passes) {
      for (const plane of planeGroups.get(layer) ?? []) {
        if (isLit(plane.netId) !== lit) continue;
        for (const { result } of plane.pours) {
          for (const island of result.islands) {
            for (const ring of island.rings) plot.addRing(ring);
          }
          canvas.unite("evenodd");
        }
        canvas.fillUnion(shade(plane.color, lit), zoneAlpha);
      }
    }
  }
  for (const lit of passes) {
    for (const layer of farToNear) {
      for (const trace of records.traces) {
        if (trace.layer !== layer || isLit(trace.netId) !== lit) continue;
        if (!visible(boundsArea(trace.bounds))) continue;
        plot.addLine(trace.pointsMm, trace.widthMm, 1.2);
      }
      canvas.fill(shade(copperColor(layer), lit));
      for (const pad of records.pads) {
        if (
          pad.resolvedLayers.length !== 1 ||
          pad.resolvedLayers[0] !== layer
        ) {
          continue;
        }
        if (isLit(pad.netId, netPlacementId(pad)) !== lit) continue;
        if (!visible(boundsArea(pad.bounds))) continue;
        addPad(plot, pad);
        canvas.fill(shade(padColor(pad, layer), lit));
      }
    }
    for (const pad of records.pads) {
      if (pad.resolvedLayers.length < 2) continue;
      if (!pad.resolvedLayers.some((l) => layers.has(l))) continue;
      if (isLit(pad.netId, netPlacementId(pad)) !== lit) continue;
      if (!visible(boundsArea(pad.bounds))) continue;
      addPad(plot, pad);
      canvas.fill(shade(THROUGH_PAD, lit));
    }
    for (const partial of [false, true]) {
      for (const via of records.vias) {
        if (isPartial(via) !== partial) continue;
        if (!via.span.some((l) => layers.has(l))) continue;
        if (isLit(via.netId) !== lit) continue;
        if (visible(boundsArea(via.bounds))) {
          plot.addDisc(via.center, via.radiusMm);
        }
      }
      canvas.fill(shade(partial ? PARTIAL_VIA : VIA, lit));
    }
  }

  if (layers.has("Drill")) {
    for (const [grow, color] of [
      [1, shade(HOLE_RIM, !highlight)],
      [0, HOLE],
    ] as const) {
      for (const drill of drills) {
        const growMm = grow * plot.frame.mmPerPx;
        const { slot, centerMm, radiusMm } = drill;
        if (slot) {
          plot.addLine([slot.a, slot.b], slot.widthMm + 2 * growMm, 1);
        } else {
          plot.addDisc(centerMm, radiusMm + growMm);
        }
      }
      canvas.fill(color);
    }
  }

  for (const { pointsMm } of keepouts) {
    plot.addHatch(pointsMm, KEEPOUT_HATCH_PX, 1.3);
    addOutline(plot, pointsMm, 2);
  }
  canvas.fill(shade(KEEPOUT, !highlight), 0.8);

  const maskFaces = (["top", "bottom"] as const).filter((face) =>
    layers.has(face === "top" ? "F.Mask" : "B.Mask"),
  );
  if (maskFaces.length > 0) {
    const openings = buildMaskOpenings({
      solderMaskExpansionMm: board.solderMaskExpansionMm,
      layerCount: board.layerCount,
      placements: projection.placements,
      freePads: projection.freePads,
      vias: projection.vias,
      records,
      padShapes: buildPadShapeIndex(projection.placements, projection.freePads),
    });
    for (const opening of openings) {
      if (!maskFaces.includes(opening.face)) continue;
      addOutline(plot, apertureShapeRing(opening.shape, opening.centerMm), 1.3);
    }
    canvas.fill(MASK, highlight ? 0.4 : 1);
  }

  for (const face of ["bottom", "top"] as const) {
    if (!layers.has(face === "top" ? "F.CrtYd" : "B.CrtYd")) continue;
    for (const lit of passes) {
      for (const placement of projection.placements) {
        if (isLit(null, placement.id) !== lit) continue;
        const regions = placementCourtyardRegionsMm(
          placement,
          undefined,
          board.designRules.dfm?.courtyardFallbackMm ?? 0,
        );
        for (const ring of regions[face]) addOutline(plot, ring, 1.3);
      }
      canvas.fill(shade(COURTYARD, lit));
    }
  }

  // Magnified silkscreen strokes would hide the copper an agent zooms in on.
  const silkAlpha = Math.min(1, Math.max(0.5, 45 * plot.frame.mmPerPx));
  const textSizeOf = silkTextSizes(projection);
  const silkReferences = new Set<string>();
  const silkTextAreas = new Map<string, AreaBuilder>();
  const tooSmall = new Set<string>();
  /** Drawn, but not large enough to read. */
  const smallTexts = new Set<string>();
  /** Silkscreen label key to its part, for reference designators. */
  const refdesLabels = new Map<string, string>();
  for (const placement of projection.placements) {
    for (const label of placement.footprint.preview?.labels ?? []) {
      if (isRefdesLabel(label)) {
        refdesLabels.set(`${placement.id}|${label.id}`, placement.id);
      }
    }
  }
  const silkFaces =
    side === "top"
      ? (["bottom", "top"] as const)
      : (["top", "bottom"] as const);
  for (const face of silkFaces) {
    if (!layers.has(face === "top" ? "F.SilkS" : "B.SilkS")) continue;
    for (const lit of passes) {
      const mine = (source: SilkSource): boolean =>
        isLit(null, source.kind === "placement" ? source.placementId : null) ===
        lit;
      for (const region of silk.regions) {
        if (region.face === face && mine(region.source)) {
          plot.addRing(region.ring);
          canvas.unite();
        }
      }
      for (const stroke of silk.strokes) {
        if (stroke.face !== face || !mine(stroke.source)) continue;
        const textMm = textSizeOf(stroke.source);
        if (textMm !== null) {
          const key =
            stroke.source.kind === "placement" && "labelId" in stroke.source
              ? `${stroke.source.placementId}|${stroke.source.labelId}`
              : JSON.stringify(stroke.source);
          if (plot.lengthPx(textMm) < MIN_SILK_TEXT_PX) {
            tooSmall.add(key);
            continue;
          }
          let box = silkTextAreas.get(key);
          if (!box) silkTextAreas.set(key, (box = new AreaBuilder()));
          for (const p of stroke.pointsMm) box.add(p.x, p.y);
          if (plot.lengthPx(textMm) < MIN_TEXT_PX) smallTexts.add(key);
        }
        plot.addLine(stroke.pointsMm, stroke.widthMm, 1);
      }
      canvas.unite();
      canvas.fillUnion(shade(SILK[face], lit), silkAlpha);
    }
  }
  // A reference that the window cuts off does not name its part.
  for (const [key, placementId] of refdesLabels) {
    const box = silkTextAreas.get(key)?.build();
    if (
      box &&
      !smallTexts.has(key) &&
      isBoxInside(plot.boxPx(box), plot.plot)
    ) {
      silkReferences.add(placementId);
    }
  }
  if (tooSmall.size > 0) {
    omitted.push(
      `${counted(tooSmall.size, "silkscreen text")} too small to draw at this scale.`,
    );
  }

  if (layers.has("Edge.Cuts")) {
    for (const ring of [outline, ...cutouts]) addOutline(plot, ring, 2);
    canvas.fill(EDGE);
  }

  for (const lit of passes) {
    const wires: Array<[PcbPointMm, PcbPointMm]> = [];
    for (const wire of ratsnest) {
      const endLit =
        isLit(wire.netId) ||
        [wire.from, wire.to].some(
          (end) => end.kind === "pad" && isLit(null, end.placementId),
        );
      if (endLit !== lit) continue;
      wires.push([wire.fromMm, wire.toMm]);
    }
    for (const [grow, color] of [
      [2.5, lit ? HALO : SUBSTRATE],
      [0, shade(UNROUTED, lit)],
    ] as const) {
      for (const [from, to] of wires) {
        plot.addDashedLine(from, to, 2 + grow, 8, 6);
        for (const end of [from, to]) {
          canvas.circle(plot.xPx(end.x), plot.yPx(end.y), 3.5 + grow / 2);
        }
      }
      canvas.fill(color, grow > 0 ? 0.75 : 1);
    }
  }

  for (const part of crossed) {
    const x = plot.xPx(part.positionMm.x);
    const y = plot.yPx(part.positionMm.y);
    for (const [widthPx, color] of [
      [6, HALO],
      [2.5, shade(NO_FOOTPRINT, isLit(null, part.id))],
    ] as const) {
      const r = CROSS_PX;
      canvas.stroke([x - r, y - r, x + r, y + r], widthPx);
      canvas.stroke([x - r, y + r, x + r, y - r], widthPx);
      canvas.fill(color);
    }
    const reach = CROSS_PX + 1;
    plot.labels.take(
      { x0: x - reach, y0: y - reach, x1: x + reach, y1: y + reach },
      LabelSpace.SHAPE,
    );
  }

  // -------------------------------------------------------------- labels

  // A pad label stays readable over the faded silkscreen of a close view.
  if (silkAlpha > 0.7) {
    for (const box of silkTextAreas.values()) {
      const built = box.build();
      if (built) plot.labels.take(plot.boxPx(built), LabelSpace.TEXT);
    }
  }
  omitted.push(...plot.drawMarkers(markers));

  const shownPads = records.pads.filter(
    (pad) =>
      areasOverlap(boundsArea(pad.bounds), area) &&
      pad.resolvedLayers.some((l) => layers.has(l)),
  );
  for (const pad of shownPads) {
    plot.labels.take(plot.boxPx(boundsArea(pad.bounds)), LabelSpace.SHAPE);
  }
  const labelledPads = shownPads
    .filter((pad) => pad.resolvedLayers.includes(labelledSide))
    .filter((pad) => isLit(pad.netId, netPlacementId(pad)));
  omitted.push(
    ...labelPads(plot, labelledPads, projection.netNames, {
      numbers: options.padNumbers !== false,
      netNames: options.netNames !== false,
    }),
  );

  if (options.references !== false && copper.length + silk.strokes.length > 0) {
    let skipped = 0;
    let farSide = 0;
    const crossedIds = new Set(crossed.map((part) => part.id));
    const parts = projection.placements
      .filter((part) => part.reference.length > 0)
      .map((part) => ({ part, extent: partAreas.get(part.id) }))
      .filter((entry) => entry.extent && visible(entry.extent))
      .map(({ part, extent }) => ({
        part,
        extent: crossedIds.has(part.id)
          ? growArea(extent!, (CROSS_PX + 5) * plot.frame.mmPerPx)
          : extent!,
      }));
    for (const lit of highlight ? [true, false] : [true]) {
      for (const { part, extent } of parts) {
        if (isLit(null, part.id) !== lit) continue;
        if (
          !crossedIds.has(part.id) &&
          (part.layer === "B.Cu") !== (labelledSide === "B.Cu")
        ) {
          farSide += 1;
          continue;
        }
        if (silkReferences.has(part.id)) continue;
        if (
          !labelReference(plot, part, extent, shade(LABEL, lit || !highlight))
        ) {
          skipped += 1;
        }
      }
    }
    if (skipped > 0) {
      omitted.push(
        `${counted(skipped, "reference designator")} without room for a readable label; draw a smaller area.`,
      );
    }
    if (farSide > 0) {
      omitted.push(
        `${counted(farSide, "part")} on the ${labelledSide === "B.Cu" ? "top" : "bottom"} side not labelled; draw the other side.`,
      );
    }
  }

  const isShown = (placementId: string): boolean => {
    const extent = partAreas.get(placementId);
    return extent !== undefined && visible(extent);
  };
  const unresolved = collectUnresolvedFootprints(projection.placements).filter(
    (item) => isShown(item.placementId),
  );
  if (unresolved.length > 0) {
    omitted.push(`${formatUnresolvedFootprintSummary(unresolved)}.`);
  }
  if (keepouts.length > 0) {
    // What stands in a keepout is what an agent looks for there.
    for (const via of records.vias) {
      plot.labels.take(plot.boxPx(boundsArea(via.bounds)), LabelSpace.SHAPE);
    }
  }
  const unnamed = labelKeepouts(plot, keepouts, shade(KEEPOUT, !highlight));
  if (unnamed > 0) {
    omitted.push(
      `${counted(unnamed, "keepout")} without room for a label; draw a smaller area.`,
    );
  }

  const outside = projection.placements.filter(
    (part) => partAreas.has(part.id) && !isShown(part.id),
  ).length;
  if (outside > 0) {
    omitted.push(`${counted(outside, "part")} outside the drawn area.`);
  }

  plot.drawFrame(options.grid !== false);
  omitted.push(...plot.omissions());

  return {
    pixels: canvas.pixels,
    widthPx: canvas.width,
    heightPx: canvas.height,
    frame: plot.frame,
    caption: [
      side === "top"
        ? "Board seen from the top. X increases to the right, Y increases upwards."
        : "Board seen from the bottom, mirrored as if it were turned over: X increases to the LEFT, Y increases upwards.",
      ...(zoneLayers > 1
        ? [
            "Zone colours mix where layers overlap; draw one copper layer to judge its plane.",
          ]
        : []),
    ].join(" "),
    legend,
    omitted,
  };
}

function addPad(plot: ImagePlot, pad: PadCopperRecord): void {
  if (pad.disc) plot.addDisc(pad.disc.center, pad.disc.radiusMm);
  else plot.addRing(pad.ring);
}

function addOutline(
  plot: ImagePlot,
  ring: readonly PcbPointMm[],
  widthPx: number,
): void {
  if (ring.length < 2) return;
  plot.addLine([...ring, ring[0]!], 0, widthPx);
}

/** Pads plus silkscreen graphics (not text) of each part, in board mm. */
function partExtents(
  placements: readonly PcbPlacedPart[],
  pads: readonly PadCopperRecord[],
  strokes: ReturnType<typeof buildSilkArtwork>["strokes"],
): Map<string, ImageAreaMm> {
  const builders = new Map<string, AreaBuilder>();
  for (const placement of placements) {
    builders.set(placement.id, new AreaBuilder());
  }
  for (const pad of pads) {
    const id = netPlacementId(pad);
    if (id) builders.get(id)?.addArea(boundsArea(pad.bounds));
  }
  for (const { source, pointsMm } of strokes) {
    if (source.kind !== "placement" || !("graphicIndex" in source)) continue;
    const builder = builders.get(source.placementId);
    for (const p of pointsMm) builder?.add(p.x, p.y);
  }
  const out = new Map<string, ImageAreaMm>();
  for (const [id, builder] of builders) {
    const area = builder.build();
    if (area) out.set(id, area);
  }
  return out;
}

/** In the middle of what the window shows of the part, else beside it. */
function labelReference(
  plot: ImagePlot,
  part: PcbPlacedPart,
  extent: ImageAreaMm,
  color: Rgb,
): boolean {
  const box = plot.boxPx(commonArea(extent, plot.area));
  const midX = (box.x0 + box.x1) / 2;
  const midY = (box.y0 + box.y1) / 2;
  const width = box.x1 - box.x0;
  const height = box.y1 - box.y0;
  const text = part.reference;
  const roomy = Math.min(
    MAX_REFERENCE_PX,
    (width / rasterTextWidth(text, 1)) * 0.7,
    height * 0.5,
  );
  const inside = Math.max(MIN_TEXT_PX + 1, Math.round(roomy));
  const beside = MIN_TEXT_PX + 2;
  const besideY = beside / 2 + 4;
  const besideX = rasterTextWidth(text, beside) / 2 + 5;
  const both = LabelSpace.TEXT | LabelSpace.SHAPE;
  const tries: Array<[number, number, number, number]> = [
    [midX, midY, inside, both],
    [midX, box.y0 - besideY, beside, both],
    [midX, box.y1 + besideY, beside, both],
    [box.x1 + besideX, midY, beside, both],
    [box.x0 - besideX, midY, beside, both],
    // On top of the part's own pads the halo keeps it readable.
    [midX, midY, beside, LabelSpace.TEXT],
    [midX, box.y0 + beside, beside, LabelSpace.TEXT],
    [midX, box.y1 - beside, beside, LabelSpace.TEXT],
  ];
  return tries.some(([x, y, sizePx, avoid]) =>
    plot.tryText(text, x, y, { sizePx, color, halo: HALO, avoid }),
  );
}

/** Pad number and net name inside each pad, where they fit. */
function labelPads(
  plot: ImagePlot,
  pads: readonly PadCopperRecord[],
  netNames: Readonly<Record<string, string>>,
  want: { numbers: boolean; netNames: boolean },
): string[] {
  let numbersSkipped = 0;
  let namesSkipped = 0;
  for (const pad of pads) {
    const number =
      want.numbers && pad.anchor.kind === "pad" ? pad.anchor.padNumber : "";
    const name =
      want.netNames && pad.netId !== null ? (netNames[pad.netId] ?? "") : "";
    if (number === "" && name === "") continue;
    const box = plot.boxPx(boundsArea(pad.bounds));
    const width = box.x1 - box.x0;
    const height = box.y1 - box.y0;
    const vertical = height > width * 1.2;
    const along = (vertical ? height : width) - 4;
    const across = (vertical ? width : height) - 3;
    const midX = (box.x0 + box.x1) / 2;
    const midY = (box.y0 + box.y1) / 2;
    const sizeFor = (text: string, room: number): number =>
      Math.floor(Math.min(13, room, along / rasterTextWidth(text, 1)));

    const lines: Array<{ text: string; sizePx: number }> = [];
    const overHole = pad.drillMm > 0;
    if (number !== "" && name !== "") {
      const numberPx = sizeFor(number, across / 2 - LINE_GAP_PX);
      const namePx = sizeFor(name, across / 2 - LINE_GAP_PX);
      if (numberPx >= MIN_TEXT_PX && namePx >= MIN_TEXT_PX) {
        lines.push(
          { text: number, sizePx: numberPx },
          { text: name, sizePx: namePx },
        );
      }
    }
    if (lines.length === 0) {
      const single = number !== "" ? number : name;
      const sizePx = sizeFor(single, across);
      if (sizePx >= MIN_TEXT_PX) lines.push({ text: single, sizePx });
      if (number !== "" && name !== "") namesSkipped += 1;
      if (lines.length === 0) {
        if (number !== "") numbersSkipped += 1;
        else namesSkipped += 1;
      }
    }
    const spacing = Math.min(across / 2, (lines[0]?.sizePx ?? 0) * 2);
    const placedLines = lines.map((line, index) => {
      const shift = lines.length === 1 ? 0 : (index - 0.5) * spacing;
      return {
        ...line,
        x: vertical ? midX + shift : midX,
        y: vertical ? midY : midY + shift,
      };
    });
    // Together or not at all: the lines are tighter than unrelated labels.
    const boxes = placedLines.map(({ text, x, y, sizePx }) =>
      plot.textBox(text, x, y, sizePx, vertical),
    );
    if (!boxes.every((box) => plot.labels.isFree(box, LabelSpace.TEXT))) {
      if (number !== "") numbersSkipped += 1;
      if (lines.length > 1 || number === "") namesSkipped += 1;
      continue;
    }
    for (const line of placedLines) {
      drawRasterText(plot.canvas, line.text, line.x, line.y, {
        sizePx: line.sizePx,
        vertical,
        color: overHole ? LABEL : PAD_TEXT,
        // On a surface pad the halo only shows where thermal vias are.
        halo: overHole ? HALO : padColor(pad, pad.resolvedLayers[0]!),
      });
    }
    for (const box of boxes) plot.labels.take(box, LabelSpace.TEXT);
  }
  const out: string[] = [];
  if (numbersSkipped > 0) {
    out.push(
      `${counted(numbersSkipped, "pad number")} that did not fit; draw a smaller area to read them.`,
    );
  }
  if (namesSkipped > 0) {
    out.push(
      `${counted(namesSkipped, "net name")} on pads that did not fit; draw a smaller area to read them.`,
    );
  }
  return out;
}
