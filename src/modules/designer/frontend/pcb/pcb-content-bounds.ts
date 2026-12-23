import type {
  DesignerPcbProjection,
  PcbBoardOutline,
  PcbPointMm,
} from "../../../../sdks";
import type { BoundsMm } from "../../../../shared/rendering/types";
import { placementBoundsMm } from "./pcb-rect-hit";

export function outlineBoundsMm(outline: PcbBoardOutline): BoundsMm {
  const { centerMm, widthMm, heightMm } = outline;
  return {
    minX: centerMm.x - widthMm / 2,
    maxX: centerMm.x + widthMm / 2,
    minY: centerMm.y - heightMm / 2,
    maxY: centerMm.y + heightMm / 2,
  };
}

/** The board outline and the parts, tracks, holes and pads around it. */
export function contentBoundsMm(projection: DesignerPcbProjection): BoundsMm {
  let all = outlineBoundsMm(projection.board.outline);
  const add = (b: BoundsMm): void => {
    all = {
      minX: Math.min(all.minX, b.minX),
      minY: Math.min(all.minY, b.minY),
      maxX: Math.max(all.maxX, b.maxX),
      maxY: Math.max(all.maxY, b.maxY),
    };
  };
  const addPoint = ({ x, y }: PcbPointMm): void =>
    add({ minX: x, minY: y, maxX: x, maxY: y });
  for (const part of projection.placements) {
    addPoint(part.positionMm);
    const bounds = placementBoundsMm(part);
    if (bounds) add(bounds);
  }
  for (const trace of projection.traces) {
    for (const p of trace.pointsNm) addPoint({ x: p.x / 1e6, y: p.y / 1e6 });
  }
  for (const item of [
    ...projection.vias,
    ...projection.freeHoles,
    ...projection.freePads,
  ]) {
    addPoint(item.centerMm);
  }
  return all;
}
