import type { PcbCopperLayerId } from "../../../sdks/designer";
import type { RasterGrid } from "./shape";

/** Memory bound: about 30 bytes of search state per node. */
export const MAX_GRID_NODES = 8_000_000;

export interface RouteGrid extends RasterGrid {
  /** Nodes per layer. */
  cells: number;
  layers: readonly PcbCopperLayerId[];
}

/** Direction k points k·45° counter-clockwise from +x. */
export const DIR_X = [1, 1, 0, -1, -1, -1, 0, 1] as const;
export const DIR_Y = [0, 1, 1, 1, 0, -1, -1, -1] as const;

/** Compass direction of an octilinear vector, or -1. */
export function directionOf(dx: number, dy: number): number {
  if (dx === 0 && dy === 0) return -1;
  if (dx !== 0 && dy !== 0 && Math.abs(dx) !== Math.abs(dy)) return -1;
  const sx = Math.sign(dx);
  const sy = Math.sign(dy);
  for (let d = 0; d < 8; d += 1) {
    if (DIR_X[d] === sx && DIR_Y[d] === sy) return d;
  }
  return -1;
}

/** 0 … 4 steps of 45° between two directions. */
export function turnBetween(a: number, b: number): number {
  const diff = Math.abs(a - b) & 7;
  return diff > 4 ? 8 - diff : diff;
}

export interface GridInput {
  /** Board bounds in nm. */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  layers: readonly PcbCopperLayerId[];
  /** Smallest track width plus clearance of the run, in nm. */
  trackPitch: number;
  /** Smallest centre distance between two neighbouring pads, in nm. */
  padPitch: number;
}

/**
 * The step divides the track pitch into whole parts, so parallel tracks pack at
 * exactly their pitch instead of the next grid line, and is fine enough that a
 * node lies close to the middle of the narrowest pad row.
 */
export function chooseGrid(input: GridInput): RouteGrid {
  const width = input.maxX - input.minX;
  const height = input.maxY - input.minY;
  const nodes = (step: number): number =>
    (Math.floor(width / step) + 1) *
    (Math.floor(height / step) + 1) *
    input.layers.length;
  const wanted = Math.min(input.trackPitch / 4, input.padPitch / 8);
  let parts = Math.max(1, Math.ceil(input.trackPitch / wanted - 1e-6));
  while (
    parts > 1 &&
    nodes(Math.ceil(input.trackPitch / parts)) > MAX_GRID_NODES
  ) {
    parts -= 1;
  }
  let step = Math.ceil(input.trackPitch / parts);
  while (nodes(step) > MAX_GRID_NODES) step = Math.ceil(step * 1.1);
  const columns = Math.floor(width / step) + 1;
  const rows = Math.floor(height / step) + 1;
  return {
    step,
    originX: Math.round(input.minX + (width - (columns - 1) * step) / 2),
    originY: Math.round(input.minY + (height - (rows - 1) * step) / 2),
    width: columns,
    height: rows,
    cells: columns * rows,
    layers: input.layers,
  };
}
