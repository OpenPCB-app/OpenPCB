// Pads of a footprint in its own frame, before it is placed on any board.

import type { PcbCopperLayerId, PcbPlacedPart } from "../../sdks/designer";
import { resolvePadCopperLayers } from "../rendering/pad-copper-layers";
import { footprintPadDrill, padDrillFields } from "../rendering/pcb/pcb-drills";
import { boundsFromPadsAndGraphics } from "../rendering/footprint-bounds";
import type { BoundsMm, FootprintRenderModel, FootprintRenderSourcePad } from "../rendering/types";
import { annularRingMm } from "./pad-annular";
import { padCopperShape } from "./pad-geometry";
import { padOutlineWorldMm, padRoundedWorldMm, ringBounds } from "./pad-outline";
import { roundedGap } from "./rounded-shape";
import { below, GEOM_EPS_MM } from "./tolerance";

const OUTER_COPPER: ReadonlySet<PcbCopperLayerId> = new Set(["F.Cu", "B.Cu"]);

/** A placement that leaves every pad where the footprint has it. */
export const FOOTPRINT_AT_ORIGIN: PcbPlacedPart = {
  id: "footprint",
  partId: "",
  componentId: "",
  reference: "",
  positionMm: { x: 0, y: 0 },
  rotationDeg: 0,
  mirrored: false,
  layer: "F.Cu",
  footprint: {
    footprintId: "",
    name: "",
    mountType: null,
    sourceHash: null,
    preview: null,
  },
};

/**
 * The box of a footprint's pads and drawings, without its texts. The `bounds`
 * of a render model are no measure of a small part: they are widened to 2 mm so
 * that it can be seen and clicked. They count only when nothing is drawn.
 */
export function footprintBoxMm(
  model: FootprintRenderModel | null | undefined,
): BoundsMm | null {
  if (!model) return null;
  const drawn = (model.pads?.length ?? 0) + (model.graphics?.length ?? 0) > 0;
  const box = drawn ? boundsFromPadsAndGraphics(model) : model.bounds;
  return box && box.maxX > box.minX && box.maxY > box.minY && Object.values(box).every(Number.isFinite) ? box : null;
}

/**
 * Copper around the plated hole or slot of a pad at its narrowest place, zero
 * or less where the hole breaks out. Null for a pad without a plated hole.
 */
export function footprintPadRingMm(
  pad: FootprintRenderSourcePad,
): number | null {
  const drill = footprintPadDrill(pad, FOOTPRINT_AT_ORIGIN);
  if (!drill?.plated) return null;
  return annularRingMm(padCopperShape(FOOTPRINT_AT_ORIGIN, pad), {
    centerMm: drill.centerMm,
    radiusMm: drill.drillMm / 2,
    ...(drill.slot ? { slot: drill.slot } : {}),
  });
}

/** The place where copper of the footprint comes nearest to one of its non-plated holes. */
export function nearestPadToHole(
  pads: readonly FootprintRenderSourcePad[],
): { pad: FootprintRenderSourcePad; hole: FootprintRenderSourcePad; gapMm: number } | null {
  const pieces = pads.map((pad) => ({ pad, shape: shapeOf(pad), isPlated: padDrillFields(pad).plated }));
  const copper = pieces.filter(({ isPlated }) => isPlated);
  const pairs = pieces
    .filter(({ isPlated }) => !isPlated)
    .flatMap((hole) => copper.map(({ pad, shape }) => ({ pad, hole: hole.pad, gapMm: roundedGap(shape, hole.shape) })));
  return pairs.length ? pairs.reduce((a, b) => (b.gapMm < a.gapMm ? b : a)) : null;
}

const outlineOf = (pad: FootprintRenderSourcePad) => padOutlineWorldMm(FOOTPRINT_AT_ORIGIN, pad);
const shapeOf = (pad: FootprintRenderSourcePad) => padRoundedWorldMm(FOOTPRINT_AT_ORIGIN, pad, outlineOf(pad));
const layersOf = (pad: FootprintRenderSourcePad) => resolvePadCopperLayers(pad, FOOTPRINT_AT_ORIGIN, OUTER_COPPER);
const shareLayer = (a: ReadonlySet<PcbCopperLayerId>, b: ReadonlySet<PcbCopperLayerId>) => [...a].some((layer) => b.has(layer));

/**
 * The two pads of different pins that come nearest to each other. The board
 * check leaves the spacing inside a footprint to the footprint, so somebody has
 * to look at it here. Pads whose shape is only known roughly are left out.
 */
export function nearestPins(
  pads: readonly FootprintRenderSourcePad[],
): { pads: [FootprintRenderSourcePad, FootprintRenderSourcePad]; gapMm: number } | null {
  const pieces = pads
    .filter((pad) => pad.number.trim() && pad.shape !== "custom" && pad.shape !== "trapezoid" && pad.widthMm > 0 && pad.heightMm > 0)
    .map((pad) => ({ pad, layers: layersOf(pad), shape: shapeOf(pad), box: ringBounds(outlineOf(pad)) }));
  let nearest: ReturnType<typeof nearestPins> = null;
  for (const [index, a] of pieces.entries()) {
    for (const b of pieces.slice(index + 1)) {
      if (a.pad.number.trim() === b.pad.number.trim() || !shareLayer(a.layers, b.layers)) continue;
      const apartMm = Math.max(a.box.minX - b.box.maxX, b.box.minX - a.box.maxX, a.box.minY - b.box.maxY, b.box.minY - a.box.maxY);
      if (nearest && apartMm >= nearest.gapMm) continue;
      const gapMm = roundedGap(a.shape, b.shape);
      // Of equally near pairs the first, whatever the last digits say.
      if (!nearest || below(gapMm, nearest.gapMm)) nearest = { pads: [a.pad, b.pad], gapMm };
    }
  }
  return nearest;
}

/**
 * Pad numbers that stand on two or more pads which do not touch: one pin on
 * one net, in several pieces of copper. A stack of touching pads is one pad.
 */
export function numbersOnSeparatePads(
  pads: readonly FootprintRenderSourcePad[],
): string[] {
  const byNumber = new Map<string, FootprintRenderSourcePad[]>();
  for (const pad of pads) {
    const number = typeof pad.number === "string" ? pad.number.trim() : "";
    if (number) byNumber.set(number, [...(byNumber.get(number) ?? []), pad]);
  }
  return [...byNumber]
    .filter(([, own]) => own.length > 1 && !isOnePiece(own))
    .map(([number]) => number);
}

function isOnePiece(pads: readonly FootprintRenderSourcePad[]): boolean {
  const pieces = pads.map((pad) =>
    pad.widthMm > 0 && pad.heightMm > 0
      ? { layers: layersOf(pad), shape: shapeOf(pad) }
      : null,
  );
  const waiting = new Set(pieces.keys());
  const reached = [0];
  waiting.delete(0);
  for (const index of reached) {
    for (const other of waiting) {
      const [a, b] = [pieces[index], pieces[other]];
      if (!a || !b || !shareLayer(a.layers, b.layers)) continue;
      if (roundedGap(a.shape, b.shape) > GEOM_EPS_MM) continue;
      reached.push(other);
      waiting.delete(other);
    }
  }
  return waiting.size === 0;
}
