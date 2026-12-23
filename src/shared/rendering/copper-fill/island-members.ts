/**
 * Which same-net copper a filled island merges with (copper-pour contract §8,
 * connectivity contract 01 §3): copper that overlaps it, or that only shares a
 * boundary with it.
 *
 * A ground plane has thousands of edges and hundreds of same-net pads, so every
 * question goes through an edge index. Copper with an island edge within reach
 * is a member; without one it lies wholly inside or outside the copper, or it
 * surrounds a whole ring, and single points decide that.
 */
import type { PcbPointMm } from "../../../sdks";
import type { RegionEdge } from "../../pcb-geometry/board-region";
import {
  pointInPolygon,
  pointInPolygonEdges,
} from "../../pcb-geometry/pcb-clearance-geometry";
import {
  projectPointToSegment,
  segmentToSegmentDistance,
} from "../../pcb-geometry/pcb-trace-geometry";
import { buildRegionIndex } from "../../pcb-geometry/region-index";
import { boundsMeet, boundsOfPoints } from "../../pcb-geometry/region-rings";
import { CONNECT_EPS_MM } from "../../pcb-geometry/tolerance";
import type { ClipperPolygon } from "./copper-fill-trace-geometry";
import { intersection, polyToPathsD } from "./copper-geometry-kernel";

export interface IslandMemberCandidate {
  /** Connectivity item key; several candidates may carry the same one. */
  key: string;
  poly: ClipperPolygon;
  /**
   * Exact disc for a via barrel or a circular pad. The sampled rings are
   * polygons, so a disc that overlaps a slanted island edge by a micron can
   * have no polygon intersection at all — membership would then disagree with
   * the connectivity touch predicate, which treats a via as a true circle.
   */
  disc?: { center: PcbPointMm; radiusMm: number };
  /**
   * Exact stadium of one trace segment: the polygon is circumscribed, and as
   * POSITIVE evidence of contact it would call a trace a hair beside the pour
   * attached.
   */
  segment?: { a: PcbPointMm; b: PcbPointMm; halfWidthMm: number };
}

/** Sorted, unique keys of the candidates that merge with the island. */
export function islandMemberKeys(
  rings: ReadonlyArray<ReadonlyArray<PcbPointMm>>,
  candidates: ReadonlyArray<IslandMemberCandidate>,
): string[] {
  const edges = rings.flatMap((ring, index) =>
    ring.map((a, i): RegionEdge => {
      const b = ring[(i + 1) % ring.length]!;
      return { a, b, bounds: boundsOfPoints([a, b]), ring: index };
    }),
  );
  const index = buildRegionIndex({ edges });
  const outerBox = boundsOfPoints(rings[0] ?? []);
  const edgesNear = (points: readonly PcbPointMm[], reachMm: number) =>
    index.edgesNear(boundsOfPoints(points), reachMm).map((i) => edges[i]!);
  // Rings of one island never cross, so counting all of them at once says
  // "inside the outer ring and in none of the holes".
  const inCopper = (p: PcbPointMm) =>
    pointInPolygonEdges(p, index.edgesStraddling(p.y).map((i) => edges[i]!));

  const touches = ({ poly, disc, segment }: IslandMemberCandidate): boolean => {
    if (disc) {
      const reach = disc.radiusMm + CONNECT_EPS_MM;
      return (
        edgesNear([disc.center], reach).some(
          (edge) =>
            projectPointToSegment(disc.center, edge.a, edge.b).distance <= reach,
        ) || inCopper(disc.center)
      );
    }
    if (segment) {
      const reach = segment.halfWidthMm + CONNECT_EPS_MM;
      return (
        edgesNear([segment.a, segment.b], reach).some(
          (edge) =>
            segmentToSegmentDistance(segment.a, segment.b, edge.a, edge.b) <=
            reach,
        ) || inCopper(segment.a)
      );
    }
    const outer = (poly[0] ?? []).map(([x, y]) => ({ x, y }));
    const box = boundsOfPoints(outer);
    if (outer.length < 3 || !boundsMeet(box, outerBox, CONNECT_EPS_MM)) {
      return false;
    }
    const near = edgesNear(outer, CONNECT_EPS_MM);
    const abuts = outer.some((a, i) => {
      const b = outer[(i + 1) % outer.length]!;
      return near.some(
        (edge) =>
          segmentToSegmentDistance(a, b, edge.a, edge.b) <= CONNECT_EPS_MM,
      );
    });
    if (abuts || inCopper(outer[0]!)) return true;
    // Left: a pad around a whole ring of the island, whose copper then lies in
    // the pad — unless the pad has a hole there.
    const surrounded = rings.some(
      ([p]) =>
        p !== undefined &&
        p.x > box.minX && p.x < box.maxX && p.y > box.minY && p.y < box.maxY &&
        pointInPolygon(p, outer),
    );
    if (!surrounded || poly.length === 1) return surrounded;
    const island = rings.map((ring) => ring.map(({ x, y }) => ({ x, y })));
    return intersection(island, polyToPathsD(poly)).length > 0;
  };

  const keys = new Set<string>();
  for (const candidate of candidates) {
    if (!keys.has(candidate.key) && touches(candidate)) keys.add(candidate.key);
  }
  return [...keys].sort();
}
