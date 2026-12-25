import { regionContainsPoint } from "../../pcb-geometry/board-region";
import type { LegalityContext } from "../../drc/drc-context";
import type { RouteGrid } from "./grid";
import type { ObstacleIndex } from "./obstacles";
import { widthOn, type RouteProfile } from "./rules";
import { NM, rasterShape } from "./shape";

/** Owner value of a node nobody may use. */
const BLOCKED = -1;

/**
 * Per profile and node: 0 = free, n > 0 = only net n may pass (the node lies
 * within reach of its copper and of nobody else's), -1 = blocked.
 */
export interface ProfileField {
  tracks: Int16Array;
  /** One entry per cell: a via crosses every layer. */
  vias: Int16Array;
  /** Same values: where a track would show in the mask opening of a pad. */
  mask: Int16Array;
  /** How many routes of the run come within reach of a track / via here. */
  trackUse: Uint8Array;
  viaUse: Uint8Array;
}

export function buildFields(
  ctx: LegalityContext,
  grid: RouteGrid,
  index: ObstacleIndex,
  profiles: readonly RouteProfile[],
  boardLayers: readonly string[],
  netIndex: (netId: string) => number,
): ProfileField[] {
  const outside = outsideCells(ctx, grid, index);
  const gridBits = grid.layers.map((l) => 1 << boardLayers.indexOf(l));
  return profiles.map((profile) => {
    const tracks = new Int16Array(grid.cells * grid.layers.length);
    const vias = new Int16Array(grid.cells);
    vias.set(outside);
    for (let l = 0; l < grid.layers.length; l += 1) {
      tracks.set(outside, l * grid.cells);
    }
    const mask = new Int16Array(tracks.length);
    const maskReach = index.reach("mask", profile.index);
    const trackReach = index.reach("track", profile.index);
    const viaReach = index.reach("via", profile.index);
    // Every nonzero track or mask reach includes half the indexed width.
    const spare = grid.layers.map((layer) => (profile.widthMm - widthOn(profile, layer)) * NM / 2);
    index.obstacles.forEach((o, i) => {
      const owner = o.passNetId === null ? BLOCKED : netIndex(o.passNetId);
      for (const [field, reach] of [
        [tracks, trackReach[i]!],
        [mask, maskReach[i]!],
      ] as const) {
        if (reach === 0) continue;
        for (let l = 0; l < grid.layers.length; l += 1) {
          if ((o.layerMask & gridBits[l]!) === 0) continue;
          const base = l * grid.cells;
          rasterShape(grid, o.shape, reach - spare[l]!, (from, to) =>
            claim(field, base + from, base + to, owner),
          );
        }
      }
      if (viaReach[i]! > 0) {
        rasterShape(grid, o.shape, viaReach[i]!, (from, to) =>
          claim(vias, from, to, owner),
        );
      }
    });
    return {
      tracks,
      vias,
      mask,
      trackUse: new Uint8Array(tracks.length),
      viaUse: new Uint8Array(vias.length),
    };
  });
}

function claim(
  field: Int16Array,
  from: number,
  to: number,
  owner: number,
): void {
  for (let n = from; n <= to; n += 1) {
    const current = field[n]!;
    if (current === 0) field[n] = owner;
    else if (current !== owner) field[n] = BLOCKED;
  }
}

/** -1 outside the board or in a cutout, 0 on it. */
function outsideCells(
  ctx: LegalityContext,
  grid: RouteGrid,
  index: ObstacleIndex,
): Int16Array {
  const cells = new Int16Array(grid.cells);
  // Wider than a step, so no row can cross the boundary between two nodes.
  const band = grid.step * 0.75;
  for (const o of index.obstacles) {
    if (o.kind !== "board-edge") continue;
    rasterShape(grid, o.shape, band, (from, to) =>
      cells.fill(-1, from, to + 1),
    );
  }
  for (let iy = 0; iy < grid.height; iy += 1) {
    const row = iy * grid.width;
    let known = false;
    let inside = false;
    for (let ix = 0; ix < grid.width; ix += 1) {
      if (cells[row + ix] === -1) {
        known = false;
        continue;
      }
      if (!known) {
        known = true;
        inside = regionContainsPoint(ctx.boardRegion, {
          x: (grid.originX + ix * grid.step) / NM,
          y: (grid.originY + iy * grid.step) / NM,
        });
      }
      if (!inside) cells[row + ix] = -1;
    }
  }
  return cells;
}
