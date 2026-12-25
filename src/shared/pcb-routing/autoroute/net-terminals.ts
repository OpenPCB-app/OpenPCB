import type { DrcTrace, DrcViaGeom } from "../../drc/drc-context";
import type { BoardState, CopperGroup } from "./board-state";
import { DIR_X, DIR_Y, directionOf, turnBetween, type RouteGrid } from "./grid";
import { padShape } from "./obstacles";
import { makeShape, NM, rasterCapsule, rasterCopper, toNm } from "./shape";

export const ALL_EXITS = 255;

/** Where a track that ends on this copper goes on to. */
export type Anchor =
  | {
      kind: "point";
      x: number;
      y: number;
      /** No node lies on the copper itself, only beside it. */
      isApart: boolean;
    }
  /** A track: the end moves on along its own direction to the centreline. */
  | { kind: "line"; ax: number; ay: number; bx: number; by: number };

/** Grid nodes at which existing copper of one net can be left or joined. */
export interface TerminalSet {
  nodes: Int32Array;
  /** Bit per direction in which a track may leave without an acute corner. */
  exits: Uint8Array;
  groups: Int32Array;
  anchors: Int32Array;
  anchorList: Anchor[];
  /** Track still to draw from a node to the pad or via centre, in steps. */
  leads: Float32Array;
}

/** Directions at 90° or more from every given leg. */
export function exitsAwayFrom(legs: readonly number[]): number {
  let mask = 0;
  for (let d = 0; d < 8; d += 1) {
    if (legs.every((leg) => leg < 0 || turnBetween(leg, d) >= 2))
      mask |= 1 << d;
  }
  return mask;
}

/** The two directions square to a track that runs in direction `d`. */
export function squareTo(d: number): number {
  return (1 << ((d + 2) & 7)) | (1 << ((d + 6) & 7));
}

/** The two directions most nearly square to a segment. */
function squareExits(dx: number, dy: number): number {
  const along = directionOf(dx, dy);
  const nearest =
    along >= 0 ? along : Math.round((Math.atan2(dy, dx) * 4) / Math.PI + 8) % 8;
  return squareTo(nearest);
}

/**
 * `passable` = the net's track may sit on this node; `stubIsClear` judges a
 * straight or once-bent stub from a pad centre to a node outside the pad.
 */
export function collectTerminals(input: {
  grid: RouteGrid;
  board: BoardState;
  groups: readonly CopperGroup[];
  passable: (node: number) => boolean;
  stubIsClear: (
    layer: number,
    points: ReadonlyArray<{ x: number; y: number }>,
  ) => boolean;
}): TerminalSet {
  const { grid, board, passable } = input;
  const nodes: number[] = [];
  const exits: number[] = [];
  const groups: number[] = [];
  const anchors: number[] = [];
  const anchorList: Anchor[] = [];
  const leads: number[] = [];
  const traceById = new Map<string, DrcTrace>(
    board.ctx.traces.map((t) => [t.id, t]),
  );
  const viaById = new Map<string, DrcViaGeom>(
    board.ctx.vias.map((v) => [v.via.id, v]),
  );
  const add = (node: number, mask: number, group: number): boolean => {
    if (!passable(node)) return false;
    nodes.push(node);
    exits.push(mask);
    groups.push(group);
    anchors.push(anchorList.length - 1);
    leads.push(leadLength(grid, node, anchorList[anchorList.length - 1]!));
    return true;
  };

  input.groups.forEach((group, g) => {
    for (const pad of group.pads) {
      const shape = padShape(pad);
      const center = { x: toNm(pad.center.x), y: toNm(pad.center.y) };
      const anchor = { kind: "point" as const, ...center, isApart: false };
      anchorList.push(anchor);
      for (let l = 0; l < grid.layers.length; l += 1) {
        if (!pad.layers.includes(grid.layers[l]!)) continue;
        let found = false;
        rasterCopper(grid, shape, (from, to) => {
          for (let c = from; c <= to; c += 1) {
            if (add(l * grid.cells + c, ALL_EXITS, g)) found = true;
          }
        });
        if (found) continue;
        // No node on the pad itself: leave it by a stub to a node beside it.
        anchor.isApart = true;
        const reach = shape.radius + grid.step * 3;
        rasterCapsule(
          grid,
          shape.minX,
          center.y,
          shape.maxX,
          center.y,
          reach + (shape.maxY - shape.minY) / 2,
          (from, to) => {
            for (let c = from; c <= to; c += 1) {
              const node = l * grid.cells + c;
              if (!passable(node)) continue;
              const at = nodePoint(grid, c);
              for (const bend of bends(center, at)) {
                const points = [center, ...bend, at];
                if (!input.stubIsClear(l, points)) continue;
                const last = points[points.length - 2]!;
                add(
                  node,
                  exitsAwayFrom([directionOf(last.x - at.x, last.y - at.y)]),
                  g,
                );
                break;
              }
            }
          },
        );
      }
    }
    for (const id of group.viaIds) {
      const via = viaById.get(id);
      if (!via) continue;
      const shape = makeShape([via.center], via.radiusMm, false);
      anchorList.push({
        kind: "point",
        x: toNm(via.center.x),
        y: toNm(via.center.y),
        isApart: false,
      });
      for (let l = 0; l < grid.layers.length; l += 1) {
        if (!via.layers.includes(grid.layers[l]!)) continue;
        rasterCopper(grid, shape, (from, to) => {
          for (let c = from; c <= to; c += 1) {
            add(l * grid.cells + c, ALL_EXITS, g);
          }
        });
      }
    }
    for (const id of group.traceIds) {
      const trace = traceById.get(id);
      if (!trace) continue;
      const l = grid.layers.indexOf(trace.layer);
      if (l < 0) continue;
      const half = trace.halfWidthMm * NM;
      for (let i = 1; i < trace.pointsMm.length; i += 1) {
        const ax = toNm(trace.pointsMm[i - 1]!.x);
        const ay = toNm(trace.pointsMm[i - 1]!.y);
        const bx = toNm(trace.pointsMm[i]!.x);
        const by = toNm(trace.pointsMm[i]!.y);
        const length = Math.hypot(bx - ax, by - ay);
        if (length === 0) continue;
        const mask = squareExits(bx - ax, by - ay);
        anchorList.push({ kind: "line", ax, ay, bx, by });
        // Close to a corner a square exit from one leg can be acute to the
        // other, so a branch starts a little way along.
        const margin = Math.min(2 * half, length / 4);
        rasterCapsule(grid, ax, ay, bx, by, half * 0.9, (from, to) => {
          for (let c = from; c <= to; c += 1) {
            const at = nodePoint(grid, c);
            const along =
              ((at.x - ax) * (bx - ax) + (at.y - ay) * (by - ay)) / length;
            if (along < margin || along > length - margin) continue;
            add(l * grid.cells + c, mask, g);
          }
        });
      }
    }
  });
  return {
    nodes: Int32Array.from(nodes),
    exits: Uint8Array.from(exits),
    groups: Int32Array.from(groups),
    anchors: Int32Array.from(anchors),
    anchorList,
    leads: Float32Array.from(leads),
  };
}

function leadLength(grid: RouteGrid, node: number, anchor: Anchor): number {
  if (anchor.kind === "line") return 0;
  const at = nodePoint(grid, node);
  const dx = Math.abs(at.x - anchor.x);
  const dy = Math.abs(at.y - anchor.y);
  return (Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy)) / grid.step;
}

export function nodePoint(
  grid: RouteGrid,
  node: number,
): { x: number; y: number } {
  const cell = node % grid.cells;
  const iy = Math.floor(cell / grid.width);
  return {
    x: grid.originX + (cell - iy * grid.width) * grid.step,
    y: grid.originY + iy * grid.step,
  };
}

/** The bend points of the (one or two) octilinear ways from a to b. */
export function bends(
  a: { x: number; y: number },
  b: { x: number; y: number },
): Array<Array<{ x: number; y: number }>> {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (dx === 0 || dy === 0 || Math.abs(dx) === Math.abs(dy)) return [[]];
  const diagonal = Math.min(Math.abs(dx), Math.abs(dy));
  const sx = Math.sign(dx) * diagonal;
  const sy = Math.sign(dy) * diagonal;
  return [[{ x: a.x + sx, y: a.y + sy }], [{ x: b.x - sx, y: b.y - sy }]];
}

/** Where a track arriving at `at` in direction `d` meets the anchor. */
export function anchorEnd(
  anchor: Anchor,
  at: { x: number; y: number },
  d: number,
): { x: number; y: number } | null {
  if (anchor.kind === "point") return { x: anchor.x, y: anchor.y };
  const ex = anchor.bx - anchor.ax;
  const ey = anchor.by - anchor.ay;
  const cross = DIR_X[d]! * ey - DIR_Y[d]! * ex;
  if (cross === 0) return null;
  const t = Math.round(
    ((anchor.ax - at.x) * ey - (anchor.ay - at.y) * ex) / cross,
  );
  return { x: at.x + t * DIR_X[d]!, y: at.y + t * DIR_Y[d]! };
}
