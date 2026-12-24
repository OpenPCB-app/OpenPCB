import { FAB_PRESETS, validateHoleAgainstFab } from "../../../../../shared/drc/fab-presets";
import { FOOTPRINT_AT_ORIGIN, footprintPadRingMm, nearestPadToHole, nearestPins, numbersOnSeparatePads } from "../../../../../shared/pcb-geometry/footprint-pads";
import { below } from "../../../../../shared/pcb-geometry/tolerance";
import { boundsFromPadsAndGraphics } from "../../../../../shared/rendering/footprint-bounds";
import { RenderImageError, renderComponentImage } from "../../../../../shared/rendering/image";
import { footprintPadDrill, padDrillFields } from "../../../../../shared/rendering/pcb/pcb-drills";
import type { FootprintRenderModel, FootprintRenderSourcePad, PointMm } from "../../../../../shared/rendering/types";
import { imageField, type McpImages } from "../../agentkit/native-mcp-images";
import { mm, xy } from "./board-model";

type Pad = FootprintRenderSourcePad;

export const MAX_LISTED_PADS = 200;
const MAX_LISTED_PLACES = 12;
const MAX_FAB_NOTES = 8;
/** The fabricator of a new board. */
const FABRICATOR = "jlcpcb_2l";

const at = ({ centerMm }: Pad) => xy(centerMm);
const numberOf = (pad: Pad) => pad.number.trim();
const isHole = (pad: Pad) => !padDrillFields(pad).plated;

/** Size and spacing, to compare with the drawing in the datasheet. */
export function footprintFacts({ name, pads }: FootprintRenderModel): Record<string, unknown> {
  const { minX, minY, maxX, maxY } = boundsFromPadsAndGraphics({ pads, graphics: [] });
  const holes = pads.filter(isHole);
  return { name, pads: pads.length - holes.length, through_hole_pads: pads.filter((pad) => footprintPadDrill(pad, FOOTPRINT_AT_ORIGIN)?.plated).length,
    pads_size_mm: [mm(maxX - minX), mm(maxY - minY)], pitch_mm: pitch(pads.filter((pad) => !isHole(pad))),
    ...(holes.length ? { holes: holes.slice(0, MAX_LISTED_PADS).map((pad) => ({ at_mm: at(pad), ...turn(pad), drill_mm: drillMm(pad) })) } : {}) };
}

/** One row for all pads of a number: the first in full, where the others are. */
export function padRow(own: readonly Pad[]): Record<string, unknown> {
  const pad = own[0]!;
  const others = own.slice(1);
  return { at_mm: at(pad), size_mm: [mm(pad.widthMm), mm(pad.heightMm)], ...turn(pad), ...(pad.drillDiameterMm ? { drill_mm: drillMm(pad) } : {}),
    ...(others.length ? { pads: own.length, others_at_mm: others.slice(0, MAX_LISTED_PLACES).map(at) } : {}) };
}

/** The numbered pads of a footprint, by number, in its own order. */
export function padsByNumber(pads: readonly Pad[]): Map<string, Pad[]> {
  const byNumber = new Map<string, Pad[]>();
  for (const pad of pads) if (numberOf(pad)) byNumber.set(numberOf(pad), [...(byNumber.get(numberOf(pad)) ?? []), pad]);
  return byNumber;
}

const turn = ({ rotationDeg }: Pad) => (rotationDeg ? { rotation_deg: rotationDeg } : {});

function drillMm(pad: Pad): number | [number, number] {
  const { drillSlotMm: slot } = padDrillFields(pad);
  return slot ? [mm(slot.widthMm), mm(slot.heightMm)] : mm(pad.drillDiameterMm!);
}

/** What a user of the footprint must know and cannot see in the table. */
export function footprintNotes({ pads }: FootprintRenderModel): string[] {
  const separate = numbersOnSeparatePads(pads);
  const holes = [...new Set(pads.flatMap((pad) => {
    const drill = footprintPadDrill(pad, FOOTPRINT_AT_ORIGIN);
    if (!drill) return [];
    const annularRingMm = footprintPadRingMm(pad);
    return validateHoleAgainstFab({ kind: drill.plated ? "pth" : "npth", drillMm: drill.drillMm, slot: Boolean(drill.slot), ...(annularRingMm === null ? {} : { annularRingMm }) }, FABRICATOR)
      .map((violation) => `${numberOf(pad) ? `Pad ${numberOf(pad)}` : `Hole at [${at(pad).join(", ")}]`}: ${violation.message}.`);
  }))];
  const near = nearestPadToHole(pads);
  const { name: fabricator, minTraceWidthMm, minClearanceMm } = FAB_PRESETS[FABRICATOR];
  const pins = nearestPins(pads);
  const thin = pads.find((pad) => Math.min(pad.widthMm, pad.heightMm) < minTraceWidthMm);
  return [
    ...(thin ? [`Pad ${numberOf(thin)} is ${mm(thin.widthMm)} x ${mm(thin.heightMm)} mm: thinner than the thinnest track of ${fabricator}, ${minTraceWidthMm} mm. Check the unit: all places and sizes are in mm.`] : []),
    ...(pins && below(pins.gapMm, minClearanceMm) ? [`Pads ${pins.pads.map(numberOf).join(" and ")} are ${mm(Math.max(0, pins.gapMm))} mm apart: ${fabricator} needs ${minClearanceMm} mm. The board check does not report the spacing inside a footprint.`] : []),
    ...(separate.length ? [`Pads that do not touch share the number ${separate.join(", ")}: they are one pin on one net, and all of them are made. OpenPCB draws no airwire between them and the router does not join them. ` +
      "Once a track or zone reaches one of them, the board check warns PIN_PADS_NOT_JOINED until copper joins the others: use a zone, or tracks to their coordinates, unless the part joins them inside."] : []),
    ...(holes.length ? [`The board check will complain about the holes, with the fabricator of a new board: ${holes.slice(0, MAX_FAB_NOTES).join(" ")}${holes.length > MAX_FAB_NOTES ? ` And ${holes.length - MAX_FAB_NOTES} more.` : ""}`] : []),
    ...(near ? [`Pad ${numberOf(near.pad)} is ${mm(near.gapMm)} mm from the hole at [${at(near.hole).join(", ")}]. The board check reports COPPER_TO_HOLE where that is less than copper_to_hole_mm of the board (pcb_set_rules): 0.25 mm on a new board, and on an older one without that value as much as copper_to_edge_mm.`] : []),
  ];
}

export function drawnNote({ graphics, pads }: FootprintRenderModel, hasOwnSilkscreen: boolean): string {
  const dot = graphics.find((graphic) => graphic.kind === "circle" && graphic.layer === "F.SilkS");
  const marked = dot?.kind === "circle" ? markedPad(dot.center, pads) : null;
  const drawn = [...(hasOwnSilkscreen ? [] : ["a silkscreen outline clear of the pads"]), ...(marked ? [`a dot at pad ${marked}`] : []),
    ...(graphics.some((graphic) => graphic.layer === "F.Fab") ? ["the body on the fabrication layer"] : []), "the courtyard", "the printed reference"];
  return `Drawn for you: ${drawn.join(", ")}.${marked ? "" : " There was no room for a dot at pin 1; draw a mark with silkscreen."} There is no 3D model.`;
}

/** The number of the pad that a mark stands beside. */
function markedPad({ x, y }: PointMm, pads: readonly Pad[]): string {
  const distance = (pad: Pad) => {
    const { minX, minY, maxX, maxY } = boundsFromPadsAndGraphics({ pads: [pad], graphics: [] });
    return Math.hypot(Math.max(minX - x, 0, x - maxX), Math.max(minY - y, 0, y - maxY));
  };
  return numberOf(pads.filter(numberOf).reduce((nearest, pad) => (distance(pad) < distance(nearest) ? pad : nearest)));
}

/** The picture of an answer; a part too large for it is no reason to fail. */
export function componentPicture(images: McpImages, component: Parameters<typeof renderComponentImage>[0]): Record<string, unknown> {
  try {
    const { png, caption } = renderComponentImage(component);
    return { picture: caption, ...imageField(images, png) };
  } catch (error) {
    if (!(error instanceof RenderImageError)) throw error;
    return { picture: `No picture: ${error.message}` };
  }
}

/** Smallest distance between the centres of two pads with different numbers. */
function pitch(pads: readonly Pad[]): number | null {
  let smallest = Infinity;
  for (const [index, a] of pads.entries()) for (const b of pads.slice(index + 1)) {
    if (a.number !== b.number) smallest = Math.min(smallest, Math.hypot(a.centerMm.x - b.centerMm.x, a.centerMm.y - b.centerMm.y));
  }
  return Number.isFinite(smallest) ? mm(smallest) : null;
}
