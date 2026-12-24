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
import { pointInPolygon } from "../../pcb-geometry/pcb-clearance-geometry";
import { indexRings, type IndexedRings } from "../../pcb-geometry/region-index";
import { boundsMeet, boundsOfPoints } from "../../pcb-geometry/region-rings";
import type { RoundedShape } from "../../pcb-geometry/rounded-shape-types";
import { CONNECT_EPS_MM } from "../../pcb-geometry/tolerance";
import type { ClipperPolygon } from "./copper-fill-trace-geometry";
import { intersection, polyToPathsD } from "./copper-geometry-kernel";

export interface IslandMemberCandidate {
  /** Connectivity item key; several candidates may carry the same one. */
  key: string;
  poly: ClipperPolygon;
  /** The copper of a pad, not a trace or a via. */
  pad?: true;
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
  /**
   * Exact copper of any other pad. Its ring too is circumscribed: it stands
   * 0.9 % of the corner radius outside a rounded rectangle.
   */
  rounded?: RoundedShape;
}

/** Sorted, unique keys of the candidates that merge with the island. */
export function islandMemberKeys(
  rings: ReadonlyArray<ReadonlyArray<PcbPointMm>>,
  candidates: ReadonlyArray<IslandMemberCandidate>,
  island: IndexedRings = indexRings(rings),
): string[] {
  const outerBox = boundsOfPoints(rings[0] ?? []);

  const touches = ({ poly, disc, segment, rounded }: IslandMemberCandidate): boolean => {
    if (disc) {
      return island.reaches(disc.center, disc.center, disc.radiusMm + CONNECT_EPS_MM);
    }
    if (segment) {
      return island.reaches(segment.a, segment.b, segment.halfWidthMm + CONNECT_EPS_MM);
    }
    const outer = rounded?.core ?? (poly[0] ?? []).map(([x, y]) => ({ x, y }));
    const reachMm = (rounded?.radiusMm ?? 0) + CONNECT_EPS_MM;
    const box = boundsOfPoints(outer);
    if (outer.length === 0 || !boundsMeet(box, outerBox, reachMm)) {
      return false;
    }
    if (outer.some((a, i) => island.reaches(a, outer[(i + 1) % outer.length]!, reachMm))) {
      return true;
    }
    // Left: a pad around a whole ring of the island, whose copper then lies in
    // the pad — unless the pad has a hole there.
    const surrounded = rings.some(
      ([p]) =>
        p !== undefined &&
        p.x > box.minX && p.x < box.maxX && p.y > box.minY && p.y < box.maxY &&
        pointInPolygon(p, outer),
    );
    if (!surrounded || poly.length === 1) return surrounded;
    const copper = rings.map((ring) => ring.map(({ x, y }) => ({ x, y })));
    return intersection(copper, polyToPathsD(poly)).length > 0;
  };

  const keys = new Set<string>();
  for (const candidate of candidates) {
    if (!keys.has(candidate.key) && touches(candidate)) keys.add(candidate.key);
  }
  return [...keys].sort();
}
