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
import { validateContour } from "../../../../../shared/rendering/pcb/contour-validation";
import { loopToContour } from "../../../../../shared/rendering/pcb/loop-ring";
import type { KicadBoardFrame, KicadPointMm } from "./kicad-frame";

/** Same endpoint tolerance as the parser's own outline chaining. */
const CHAIN_EPSILON_MM = 0.01;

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
    // Footprint children are stored relative to the footprint, unrotated and
    // already flipped, on both sides of the board.
    const place = (p: KicadPointMm): PcbPointMm => {
      const local = frame.pointMm(p);
      if (!owner) return local;
      const at = frame.pointMm(owner.at);
      const turned = transformPadCenterMm(
        local,
        frame.textRotationDeg(owner.rotationDeg),
        false,
      );
      return { x: at.x + turned.x, y: at.y + turned.y };
    };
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

  const chained = chainEdgesToLoops(edges, CHAIN_EPSILON_MM);
  if (chained.openChainCount > 0) approximated = true;
  for (const loop of chained.loops) {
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
  const centerMm = {
    x: a.x + (by * mm - my * bb) / (2 * cross),
    y: a.y + (mx * bb - bx * mm) / (2 * cross),
  };
  // start → middle → end turning left is counter-clockwise.
  const arc = { centerMm, cw: cross < 0 };
  return [
    { from: a, to: m, arc },
    { from: m, to: b, arc },
  ];
}

function ringAreaMm2(ring: readonly PcbPointMm[]): number {
  let twice = 0;
  ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length]!;
    twice += p.x * q.y - q.x * p.y;
  });
  return Math.abs(twice) / 2;
}
