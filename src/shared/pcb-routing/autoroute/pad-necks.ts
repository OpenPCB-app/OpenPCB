import type { DrcPad, LegalityContext } from "../../drc/drc-context";
import { isNeckIn, neckZoneAt } from "../../drc/pad-neck";
import { DIR_X, DIR_Y, directionOf, type RouteGrid } from "./grid";
import { bends, exitsAwayFrom, nodePoint } from "./net-terminals";
import type { RouteSegment } from "./router";
import type { RouteProfile } from "./rules";
import { NM, toNm } from "./shape";

/** Choices per pad: enough for a neighbour's route to take the best ones. */
const MAX_NECKS = 12;

/**
 * A way out of a crowded pad on a track narrower than the rest of the route,
 * from the pad's centre to the first node the full width fits on.
 */
export interface PadNeck {
  pad: DrcPad;
  /** Group of the net that the pad belongs to. */
  group: number;
  /** Layer of the grid. */
  layer: number;
  /** From the pad's centre to the gate, in nm. */
  points: ReadonlyArray<{ x: number; y: number }>;
  segments: readonly RouteSegment[];
  widthMm: number;
  /** The node at which the full width starts. */
  gate: number;
  /** Bit per direction in which the route may go on from the gate. */
  exits: number;
  /**
   * What it costs, in steps of full-width track with the same resistance, so a
   * short and wide neck wins.
   */
  cost: number;
  /** Routes of other nets in the run that lie too close to it. */
  use: number;
}

/** The best necks of one pad, the cheapest first, their gates spread out. */
export function necksOf(input: {
  ctx: LegalityContext;
  grid: RouteGrid;
  profile: RouteProfile;
  netId: string;
  pad: DrcPad;
  group: number;
  layer: number;
  passable: (node: number) => boolean;
  /** The node leads to open ground, not into a pocket. */
  leadsOut: (node: number) => boolean;
  /** Widest track, up to the full width, that fits on this line; 0 = none. */
  widestOn: (points: PadNeck["points"]) => number;
}): PadNeck[] {
  const { ctx, grid, profile, netId, pad, layer } = input;
  const zoneOf = (widthMm: number) =>
    neckZoneAt(ctx, pad, grid.layers[layer]!, netId, widthMm);
  const zone = zoneOf(profile.widthMm);
  if (!zone) return [];
  const classMm =
    ctx.netClasses.find((c) => c.id === profile.netClassId)?.traceWidthMm ?? 0;
  // The DRC measures a neck against the class, which a current can exceed.
  const classZone = classMm < profile.widthMm ? zoneOf(classMm) : zone;

  const center = { x: toNm(pad.center.x), y: toNm(pad.center.y) };
  const reach = Math.max(...zone.neighbours.map((n) => n.reachMm));
  const column = (mm: number): number =>
    Math.round((mm * NM - grid.originX) / grid.step);
  const row = (mm: number): number =>
    Math.round((mm * NM - grid.originY) / grid.step);
  const x0 = Math.max(1, column(pad.bounds.minX - reach));
  const x1 = Math.min(grid.width - 2, column(pad.bounds.maxX + reach));
  const y0 = Math.max(1, row(pad.bounds.minY - reach));
  const y1 = Math.min(grid.height - 2, row(pad.bounds.maxY + reach));
  const found: PadNeck[] = [];
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const gate = layer * grid.cells + y * grid.width + x;
      if (!input.passable(gate)) continue;
      const onEdge = DIR_X.some(
        (dx, d) => !input.passable(gate + dx + DIR_Y[d]! * grid.width),
      );
      if (!onEdge) continue;
      const at = nodePoint(grid, gate);
      for (const middle of bends(center, at)) {
        const points = [center, ...middle, at];
        const widthMm = input.widestOn(points);
        if (widthMm === 0) continue;
        if (widthMm < profile.widthMm) {
          const allowed = widthMm < classMm ? classZone : zone;
          const inMm = points.map((p) => ({ x: p.x / NM, y: p.y / NM }));
          if (!allowed || !isNeckIn(allowed, inMm)) continue;
        }
        const segments = points.slice(1).map((p, i) => ({
          layer,
          ax: points[i]!.x,
          ay: points[i]!.y,
          bx: p.x,
          by: p.y,
          widthMm,
        }));
        const length = segments.reduce(
          (sum, s) => sum + Math.hypot(s.bx - s.ax, s.by - s.ay),
          0,
        );
        const last = points[points.length - 2]!;
        found.push({
          pad,
          group: input.group,
          layer,
          points,
          segments,
          widthMm,
          gate,
          exits: exitsAwayFrom([directionOf(last.x - at.x, last.y - at.y)]),
          cost: (length / grid.step) * (profile.widthMm / widthMm),
          use: 0,
        });
      }
    }
  }
  found.sort((a, b) => a.cost - b.cost);
  const apart = (profile.widthMm / 2) * NM;
  const kept: PadNeck[] = [];
  for (const neck of found) {
    if (kept.length === MAX_NECKS) break;
    const p = nodePoint(grid, neck.gate);
    const near = kept.some((k) => {
      const q = nodePoint(grid, k.gate);
      return Math.hypot(p.x - q.x, p.y - q.y) < apart;
    });
    if (!near && input.leadsOut(neck.gate)) kept.push(neck);
  }
  return kept;
}
