/**
 * The box around a part's courtyard, as the DRC's COURTYARD_OVERLAP check sees
 * it: what placement tools keep free. Taken once in the part's own frame, so a
 * search can turn and move it without reading the footprint again.
 */
import type { PcbPlacedPart, PcbPointMm } from "../../sdks/designer";
import type { RawFootprintLookup } from "./courtyard";
import { placementCourtyardRegionsMm } from "./courtyard-rings";
import { placementMirrorX, transformPadCenterMm } from "./pad-geometry";

export interface CourtyardBoxMm {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function around(points: readonly PcbPointMm[]): CourtyardBoxMm | null {
  if (points.length === 0) return null;
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const { x, y } of points) {
    box.minX = Math.min(box.minX, x);
    box.minY = Math.min(box.minY, y);
    box.maxX = Math.max(box.maxX, x);
    box.maxY = Math.max(box.maxY, y);
  }
  return Object.values(box).every(Number.isFinite) ? box : null;
}

/** Both faces together, unturned and unmirrored about the part's origin; null when nothing describes the part. */
export function localCourtyardBoxMm(
  placement: PcbPlacedPart,
  lookupRaw: RawFootprintLookup | undefined,
  fallbackMm: number,
): CourtyardBoxMm | null {
  const atOrigin: PcbPlacedPart = { ...placement, positionMm: { x: 0, y: 0 }, rotationDeg: 0, layer: "F.Cu", mirrored: false };
  const { top, bottom } = placementCourtyardRegionsMm(atOrigin, lookupRaw, fallbackMm);
  return around([...top, ...bottom].flat());
}

/** The corners of `localCourtyardBoxMm` where the part stands now, turned with it. */
export function placedCourtyardCornersMm(local: CourtyardBoxMm, placement: PcbPlacedPart): PcbPointMm[] {
  const { minX, minY, maxX, maxY } = local;
  const { x, y } = placement.positionMm;
  return [
    { x: minX, y: minY },
    { x: maxX, y: minY },
    { x: maxX, y: maxY },
    { x: minX, y: maxY },
  ].map((corner) => {
    const turned = transformPadCenterMm(corner, placement.rotationDeg, placementMirrorX(placement));
    return { x: turned.x + x, y: turned.y + y };
  });
}

/** The upright box around `placedCourtyardCornersMm`. Exact for quarter turns. */
export function placedCourtyardBoxMm(local: CourtyardBoxMm, placement: PcbPlacedPart): CourtyardBoxMm {
  return around(placedCourtyardCornersMm(local, placement))!;
}
