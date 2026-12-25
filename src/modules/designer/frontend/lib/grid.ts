import {
  SCHEMATIC_GRID_NM,
  snapPointNm,
} from "../../../../shared/domain/editor-grid";

/**
 * Where the copies of `points` go: together, two steps away, or further when one of them
 * would lie exactly on a point of `taken` and hide it.
 */
export function copyPositionsNm(
  points: readonly { x: number; y: number }[],
  taken: readonly { x: number; y: number }[],
  snap: boolean,
) {
  const key = ({ x, y }: { x: number; y: number }) => `${x},${y}`;
  const used = new Set(taken.map(key));
  for (let shiftNm = 2 * SCHEMATIC_GRID_NM; ; shiftNm += 2 * SCHEMATIC_GRID_NM) {
    const copies = points.map((point) =>
      snapPointNm(
        { x: point.x + shiftNm, y: point.y + shiftNm },
        snap ? SCHEMATIC_GRID_NM : 0,
      ),
    );
    if (!copies.some((copy) => used.has(key(copy)))) return copies;
  }
}

/** Gesture-only axis alignment; never a normalization pass over stored geometry. */
export function snapWireWaypointNm(
  cursor: { x: number; y: number },
  previous: { x: number; y: number },
  gridNm: number,
  pixelsPerMm: number,
): { x: number; y: number } {
  const tolerance = Math.min(
    50_000,
    Math.round(3_000_000 / Math.max(1, pixelsPerMm)),
  );
  const snapped = snapPointNm(cursor, gridNm);
  return {
    x: Math.abs(cursor.x - previous.x) <= tolerance ? previous.x : snapped.x,
    y: Math.abs(cursor.y - previous.y) <= tolerance ? previous.y : snapped.y,
  };
}
