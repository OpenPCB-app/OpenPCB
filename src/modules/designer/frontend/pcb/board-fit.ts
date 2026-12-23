import type {
  DesignerPcbProjection,
  PcbBoardOutline,
  PcbPointMm,
} from "../../../../sdks";
import {
  padOutlineWorldMm,
  freePadOutlineWorldMm,
} from "../../../../shared/pcb-geometry/pad-outline";
import { placementPads } from "../../../../shared/pcb-geometry/pad-geometry";
import { computeOutlineBboxMm } from "../../../../shared/pcb-geometry/outline-geometry";
import { placementKeepoutExtentMm } from "../../../../shared/pcb-geometry/placement-extent";
import { collectDrills } from "./pcb-drills";

export interface BoardBoundsMm {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Bare board left around the content by "Fit to parts". */
const FIT_MARGIN_MM = 2;

/**
 * The box around every part, pad, hole, track, via and cutout as they lie on
 * the board, or null when there is none. Copper zones do not count: a pour is
 * cut to the outline, so a zone drawn past the edge is normal and must not hold
 * it back.
 */
export function boardContentBoundsMm(
  projection: DesignerPcbProjection,
): BoardBoundsMm | null {
  const bounds: BoardBoundsMm = {
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
  };
  const include = (point: PcbPointMm, radiusMm = 0): void => {
    bounds.minX = Math.min(bounds.minX, point.x - radiusMm);
    bounds.minY = Math.min(bounds.minY, point.y - radiusMm);
    bounds.maxX = Math.max(bounds.maxX, point.x + radiusMm);
    bounds.maxY = Math.max(bounds.maxY, point.y + radiusMm);
  };

  for (const placement of projection.placements) {
    const padRings = placementPads(placement).map((pad) =>
      padOutlineWorldMm(placement, pad),
    );
    const extent = placementKeepoutExtentMm(placement, padRings);
    for (const point of extent ?? [placement.positionMm]) include(point);
  }
  for (const pad of projection.freePads) {
    for (const point of freePadOutlineWorldMm(pad)) include(point);
  }
  for (const trace of projection.traces) {
    for (const point of trace.pointsNm) {
      include(
        { x: point.x / 1_000_000, y: point.y / 1_000_000 },
        trace.widthMm / 2,
      );
    }
  }
  for (const via of projection.vias) include(via.centerMm, via.diameterMm / 2);
  for (const drill of collectDrills(
    [],
    projection.placements,
    projection.freeHoles,
    projection.freePads,
  )) {
    const ends = drill.slot ? [drill.slot.a, drill.slot.b] : [drill.centerMm];
    for (const end of ends) include(end, drill.radiusMm);
  }
  for (const { shape } of projection.board.cutouts ?? []) {
    const { centerMm, widthMm, heightMm } = computeOutlineBboxMm(shape);
    include({ x: centerMm.x - widthMm / 2, y: centerMm.y - heightMm / 2 });
    include({ x: centerMm.x + widthMm / 2, y: centerMm.y + heightMm / 2 });
  }

  return Number.isFinite(bounds.minX) ? bounds : null;
}

/** Up to the next 0.1 mm, so rounding never eats into the margin. */
const roundUpMm = (mm: number): number => Math.max(1, Math.ceil(mm * 10) / 10);

/**
 * The smallest outline of the board's own shape that holds everything on it,
 * or null for an empty board. A drawn outline has no width and height to set,
 * so it becomes a rectangle.
 */
export function fitOutlineToContent(
  projection: DesignerPcbProjection,
): PcbBoardOutline | null {
  const content = boardContentBoundsMm(projection);
  if (!content) return null;
  const { outline } = projection.board;
  // A rounded corner cuts r(1 - 1/√2) into the diagonal; without this much more
  // margin a pad in the corner of the box would hang over the arc.
  const marginMm =
    FIT_MARGIN_MM +
    (outline.kind === "roundrect"
      ? outline.cornerRadiusMm * (1 - Math.SQRT1_2)
      : 0);
  const width = content.maxX - content.minX + 2 * marginMm;
  const height = content.maxY - content.minY + 2 * marginMm;
  const centerMm = {
    x: (content.minX + content.maxX) / 2,
    y: (content.minY + content.maxY) / 2,
  };
  switch (outline.kind) {
    case "rect":
    case "roundrect":
      return {
        ...outline,
        widthMm: roundUpMm(width),
        heightMm: roundUpMm(height),
        centerMm,
      };
    case "circle": {
      const diameterMm = roundUpMm(Math.hypot(width, height));
      return { ...outline, widthMm: diameterMm, heightMm: diameterMm, centerMm };
    }
    default:
      return {
        kind: "rect",
        widthMm: roundUpMm(width),
        heightMm: roundUpMm(height),
        centerMm,
      };
  }
}
