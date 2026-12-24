/**
 * Board shape from the `.kicad_pcb` Edge.Cuts: the outer outline plus every
 * inner loop as a cutout. Without the inner loops a slot or window would be
 * missing from the finished board.
 *
 * All points are converted by the import's one `KicadBoardFrame` before
 * anything is derived from them, so arc directions and areas need no second
 * conversion.
 */

import type {
  PcbBoardCutout,
  PcbBoardCutoutShape,
  PcbBoardOutline,
  PcbPointMm,
} from "../../../../../sdks/designer";
import type { ParsedKicadPcb } from "../../../../library/backend/infrastructure/parsers/kicad/kicad-pcb-parser";
import { pointInPolygon } from "../../../../../shared/pcb-geometry/pcb-clearance-geometry";
import { transformPadCenterMm } from "../../../../../shared/pcb-geometry/pad-geometry";
import {
  computeOutlineBboxMm,
  flattenCutout,
} from "../../../../../shared/pcb-geometry/outline-geometry";
import {
  chainEdgesToLoops,
  type EdgeSeg,
} from "../../../../../shared/rendering/pcb/chain-edges";
import {
  CONTOUR_POINT_EPSILON_MM,
  validateContour,
} from "../../../../../shared/rendering/pcb/contour-validation";
import { loopToContour } from "../../../../../shared/rendering/pcb/loop-ring";
import type { KicadBoardFrame, KicadPointMm } from "./kicad-frame";

/** Same endpoint tolerance as the parser's own outline chaining. */
const CHAIN_EPSILON_MM = 0.01;

/** Room around the copper of a board that has no outline. */
const DRAWN_AROUND_MARGIN_MM = 2;

export interface ImportedBoardShape {
  /** Null when no closed loop exists. */
  outline: PcbBoardOutline | null;
  cutouts: PcbBoardCutout[];
  /** Some Edge.Cuts geometry is not part of the result. */
  approximated: boolean;
}

export function buildBoardShape(
  pcb: ParsedKicadPcb,
  frame: KicadBoardFrame,
): ImportedBoardShape {
  if (pcb.edgeCuts.length === 0)
    return { outline: rectangleAroundCopper(pcb, frame), cutouts: [], approximated: false };
  const ownerByIndex = new Map(pcb.footprints.map((fp) => [fp.sourceIndex, fp]));
  const edges: EdgeSeg[] = [];
  const shapes: PcbBoardCutoutShape[] = [];
  let approximated = false;

  for (const edge of pcb.edgeCuts) {
    const index = edge.source.footprintIndex;
    const owner = index === null ? null : ownerByIndex.get(index);
    if (owner === undefined) {
      approximated = true;
      continue;
    }
    const place = (p: KicadPointMm): PcbPointMm =>
      owner ? placeOf(owner, p, frame) : frame.pointMm(p);
    if (edge.kind === "line") {
      edges.push({ from: place(edge.start), to: place(edge.end) });
    } else if (edge.kind === "arc") {
      edges.push(
        ...arcEdges(place(edge.start), place(edge.mid), place(edge.end)),
      );
    } else {
      const centerMm = place(edge.center);
      const rim = place(edge.edge);
      const d = 2 * Math.hypot(rim.x - centerMm.x, rim.y - centerMm.y);
      if (d > 0)
        shapes.push({ kind: "circle", widthMm: d, heightMm: d, centerMm });
    }
  }

  // Drawn gaps are bridged only where there are any: joining points pulls the
  // ends of an arc off its circle, and the contour would be refused for that.
  const exact = chainEdgesToLoops(edges, CONTOUR_POINT_EPSILON_MM);
  const bridged = chainEdgesToLoops(exact.openEdges, CHAIN_EPSILON_MM);
  if (bridged.openChainCount > 0) approximated = true;
  for (const loop of [...exact.loops, ...bridged.loops]) {
    const contour = loopToContour(loop);
    if (validateContour(contour).ok) shapes.push(contour);
    else approximated = true;
  }

  const loops = shapes
    .map((shape) => {
      const ring = flattenCutout(shape);
      return { shape, ring, areaMm2: ringAreaMm2(ring) };
    })
    .sort((a, b) => b.areaMm2 - a.areaMm2);
  const outer = loops[0];
  if (!outer) return { outline: null, cutouts: [], approximated };

  const cutouts: PcbBoardCutout[] = [];
  for (const { shape, ring } of loops.slice(1)) {
    if (ring.every((p) => pointInPolygon(p, outer.ring)))
      cutouts.push({ id: crypto.randomUUID(), shape });
    else approximated = true;
  }
  return { outline: outlineOf(outer.shape, outer.ring), cutouts, approximated };
}

/**
 * Footprint children are stored relative to the footprint, unrotated and already
 * flipped, on both sides of the board.
 */
function placeOf(
  owner: ParsedKicadPcb["footprints"][number],
  p: KicadPointMm,
  frame: KicadBoardFrame,
): PcbPointMm {
  const at = frame.pointMm(owner.at);
  const turned = transformPadCenterMm(
    frame.pointMm(p),
    frame.textRotationDeg(owner.rotationDeg),
    false,
  );
  return { x: at.x + turned.x, y: at.y + turned.y };
}

/** A drawing in progress often has no outline yet. Null for a board without copper. */
function rectangleAroundCopper(
  pcb: ParsedKicadPcb,
  frame: KicadBoardFrame,
): PcbBoardOutline | null {
  const reached = [
    ...pcb.footprints.flatMap((fp) =>
      fp.pads.map(({ at, sizeMm }) => ({
        ...placeOf(fp, at, frame),
        r: sizeMm ? Math.hypot(sizeMm.widthMm, sizeMm.heightMm) / 2 : 0,
      })),
    ),
    ...pcb.segments.flatMap(({ start, end, widthMm }) =>
      [start, end].map((p) => ({ ...frame.pointMm(p), r: widthMm / 2 })),
    ),
    ...pcb.vias.map(({ at, sizeMm }) => ({ ...frame.pointMm(at), r: sizeMm / 2 })),
    ...pcb.zones.flatMap(({ polygonPointsMm }) =>
      polygonPointsMm.map((p) => ({ ...frame.pointMm(p), r: 0 })),
    ),
  ];
  if (reached.length === 0) return null;
  let [left, bottom, right, top] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { x, y, r } of reached) {
    left = Math.min(left, x - r);
    bottom = Math.min(bottom, y - r);
    right = Math.max(right, x + r);
    top = Math.max(top, y + r);
  }
  return {
    kind: "rect",
    widthMm: right - left + 2 * DRAWN_AROUND_MARGIN_MM,
    heightMm: top - bottom + 2 * DRAWN_AROUND_MARGIN_MM,
    centerMm: { x: (left + right) / 2, y: (bottom + top) / 2 },
  };
}

/** Straight-sided boards stay plain polygons; arcs are kept exact. */
function outlineOf(
  shape: PcbBoardCutoutShape,
  ring: PcbPointMm[],
): PcbBoardOutline {
  if (shape.kind !== "contour" || shape.segments.some((s) => s.type === "arc"))
    return shape;
  const polygon: PcbBoardOutline = {
    kind: "polygon",
    widthMm: shape.widthMm,
    heightMm: shape.heightMm,
    centerMm: shape.centerMm,
    pointsMm: ring,
  };
  return { ...polygon, ...computeOutlineBboxMm(polygon) };
}

/**
 * A three-point arc as two arcs split at its middle point. A slot end or a
 * D-shaped cutout then always has the three segments a stored contour needs.
 */
function arcEdges(a: PcbPointMm, m: PcbPointMm, b: PcbPointMm): EdgeSeg[] {
  const mx = m.x - a.x;
  const my = m.y - a.y;
  const bx = b.x - a.x;
  const by = b.y - a.y;
  const cross = mx * by - my * bx;
  if (Math.abs(cross) < 1e-9) return [{ from: a, to: b }];
  const mm = mx * mx + my * my;
  const bb = bx * bx + by * by;
  const centerMm = roundCenter(
    {
      x: a.x + (by * mm - my * bb) / (2 * cross),
      y: a.y + (mx * bb - bx * mm) / (2 * cross),
    },
    [a, m, b],
  );
  // start → middle → end turning left is counter-clockwise.
  const arc = { centerMm, cw: cross < 0 };
  return [
    { from: a, to: m, arc },
    { from: m, to: b, arc },
  ];
}

/**
 * KiCad saves an arc as three points on a 1 nm grid, so the centre computed
 * from them is a little off the drawn one, and the Gerber writer would have to
 * bridge the gap at each end with a 1 nm line. The drawn centre is the round
 * number nearby that fits the three points as well as their own rounding does.
 */
function roundCenter(
  center: PcbPointMm,
  points: readonly PcbPointMm[],
): PcbPointMm {
  for (const perMm of [10_000, 100_000, 1_000_000]) {
    const round = {
      x: Math.round(center.x * perMm) / perMm,
      y: Math.round(center.y * perMm) / perMm,
    };
    const radii = points.map((p) => Math.hypot(p.x - round.x, p.y - round.y));
    if (Math.max(...radii) - Math.min(...radii) <= 1e-6) return round;
  }
  return center;
}

function ringAreaMm2(ring: readonly PcbPointMm[]): number {
  let twice = 0;
  ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length]!;
    twice += p.x * q.y - q.x * p.y;
  });
  return Math.abs(twice) / 2;
}
