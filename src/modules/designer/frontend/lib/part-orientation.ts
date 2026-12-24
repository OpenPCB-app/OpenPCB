import { normalizeRotationDeg } from "../../../../shared/pcb-geometry/rotation";

export type QuarterTurn = 0 | 90 | 180 | 270;

export interface Orientation {
  rotationDeg: QuarterTurn;
  mirrored: boolean;
}

export const UPRIGHT: Orientation = { rotationDeg: 0, mirrored: false };

/** The editors store quarter turns only; an imported angle goes to its nearest one first. */
export function turned(rotationDeg: number, by: number): QuarterTurn {
  return normalizeRotationDeg(normalizeRotationDeg(rotationDeg) + by);
}

/**
 * Left and right change places as the sheet shows it. A part is mirrored first and
 * turned after, so the turn changes its direction too.
 */
export function mirroredLeftRight(part: {
  rotationDeg: number;
  mirrored: boolean;
}): Orientation {
  return { rotationDeg: turned(-part.rotationDeg, 0), mirrored: !part.mirrored };
}
