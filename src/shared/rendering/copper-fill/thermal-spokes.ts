/**
 * How many copper bridges a pad really has across its thermal relief
 * (copper-pour contract 04 §6), read from the finished island: a clearance halo
 * or the minimum width can remove a planned spoke, or cut it off from the pour
 * further out.
 *
 * The bridges are counted where the island crosses the ring half-way through
 * the relief gap, as KiCad's zone-connection check does.
 */
import type { PcbPointMm } from "../../../sdks";
import { pointInPolygon } from "../../pcb-geometry/pcb-clearance-geometry";
import type { IndexedRings, LinkedEdge } from "../../pcb-geometry/region-index";
import { boundsMeet, boundsOfPoints } from "../../pcb-geometry/region-rings";
import { ringSignedArea } from "../../pcb-geometry/ring-utils";
import { orient } from "../../pcb-geometry/segment-predicates";
import { CONNECT_EPS_MM } from "../../pcb-geometry/tolerance";
import { islandMemberKeys, type IslandMemberCandidate } from "./island-members";

export interface ThermalPad {
  /** The pad's connectivity item key. */
  key: string;
  /** The pad outline grown by half the relief gap, counter-clockwise. */
  midGapRing: readonly PcbPointMm[];
}

/** Bridges of one thermal pad into one island: spokes and traces together. */
export interface ThermalSpokes {
  padKey: string;
  count: number;
}

/** Where `a→b` crosses `c→d`, as a fraction of `a→b`; null when it does not. */
function crossingAt(
  a: PcbPointMm,
  b: PcbPointMm,
  c: PcbPointMm,
  d: PcbPointMm,
): number | null {
  const sideA = orient(c, d, a);
  const sideB = orient(c, d, b);
  // Half-open: a crossing at a shared corner belongs to one of the two edges.
  if (sideA > 0 === sideB > 0) return null;
  if (orient(a, b, c) > 0 === orient(a, b, d) > 0) return null;
  return sideA / (sideA - sideB);
}

function pointAt(a: PcbPointMm, b: PcbPointMm, t: number): PcbPointMm {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/** The island's boundary passing through the ring. */
interface Crossing {
  /** Position on the ring: edge number plus fraction. */
  onRing: number;
  edge: LinkedEdge;
  /** Position on that island edge. */
  onEdge: number;
  /** The boundary leaves the pad here. */
  outward: boolean;
  point: PcbPointMm;
}

function ringCrossings(
  island: IndexedRings,
  ring: readonly PcbPointMm[],
): Crossing[] {
  const found: Crossing[] = [];
  ring.forEach((a, i) => {
    const b = ring[(i + 1) % ring.length]!;
    for (const edge of island.edgesNear(boundsOfPoints([a, b]), 0)) {
      const t = crossingAt(a, b, edge.a, edge.b);
      const onEdge = crossingAt(edge.a, edge.b, a, b);
      if (t === null || onEdge === null) continue;
      found.push({
        onRing: i + t,
        edge,
        onEdge,
        outward: orient(a, b, edge.a) > 0,
        point: pointAt(a, b, t),
      });
    }
  });
  return found.sort((p, q) => p.onRing - q.onRing);
}

/** The ring's corners passed on the way back (clockwise) from `from` to `to`. */
function cornersBack(
  ring: readonly PcbPointMm[],
  from: number,
  to: number,
): PcbPointMm[] {
  const out: PcbPointMm[] = [];
  const last = from > to ? from : from + ring.length;
  for (let i = Math.ceil(last) - 1; i > to; i -= 1) out.push(ring[i % ring.length]!);
  return out;
}

/**
 * The spokes of the pour across the ring that lead somewhere. The copper beyond
 * the ring is walked along its edge, material on the left: that closes a loop
 * through every spoke of one piece. A clockwise loop is the relief itself, with
 * the pour around it. A counter-clockwise one bounds the piece from outside;
 * without other copper of the net in it, the piece is a dead end.
 *
 * Copper inside another pad of the net (a thermal via in its exposed pad) is
 * that pad's own and no bridge into the pour.
 */
function countPourSpokes(
  island: IndexedRings,
  ring: readonly PcbPointMm[],
  leadsOn: (outline: readonly PcbPointMm[]) => boolean,
  inOtherPad: (point: PcbPointMm) => boolean,
): number {
  const crossings = ringCrossings(island, ring);
  const byEdge = new Map<LinkedEdge, Crossing[]>();
  for (const crossing of [...crossings].sort((p, q) => p.onEdge - q.onEdge)) {
    const known = byEdge.get(crossing.edge);
    if (known) known.push(crossing);
    else byEdge.set(crossing.edge, [crossing]);
  }
  // Copper runs along the ring from an outward crossing to the next one.
  const startOf = new Map<Crossing, Crossing>();
  const bridges = new Set<Crossing>();
  crossings.forEach((start, i) => {
    if (!start.outward) return;
    const end = crossings[(i + 1) % crossings.length]!;
    startOf.set(end, start);
    if (!inOtherPad(pointAt(start.point, end.point, 0.5))) bridges.add(start);
  });

  const open = new Set(startOf.values());
  let count = 0;
  for (const first of open) {
    const outline: PcbPointMm[] = [];
    let spokes = 0;
    let start: Crossing | undefined = first;
    while (start && open.delete(start)) {
      if (bridges.has(start)) spokes += 1;
      outline.push(start.point);
      const { edge: from, onEdge } = start;
      let edge = from;
      let end = byEdge.get(from)!.find((c) => c.onEdge > onEdge);
      while (!end) {
        outline.push(edge.b);
        edge = edge.next;
        end = byEdge.get(edge)?.[0];
      }
      outline.push(end.point);
      start = startOf.get(end);
      if (start) outline.push(...cornersBack(ring, end.onRing, start.onRing));
    }
    if (ringSignedArea(outline) < 0 || leadsOn(outline)) count += spokes;
  }
  return count;
}

/** Trace crossings of the relief where the pour has no copper: hand-drawn spokes. */
function countTraceSpokes(
  island: IndexedRings,
  ring: readonly PcbPointMm[],
  members: readonly IslandMemberCandidate[],
): number {
  let count = 0;
  for (const { segment } of members) {
    if (!segment) continue;
    ring.forEach((c, i) => {
      const { a, b } = segment;
      const t = crossingAt(a, b, c, ring[(i + 1) % ring.length]!);
      if (t !== null && !island.contains(pointAt(a, b, t))) count += 1;
    });
  }
  return count;
}

/**
 * The bridges of every thermal pad that is a member of the island. Traces count
 * only beside a spoke of the pour: without one the pad is not joined by its
 * relief at all. Whether the only pad of an island is joined to anything is not
 * known here, so none of its spokes is called a dead end.
 */
export function islandThermalSpokes(
  island: IndexedRings,
  memberKeys: readonly string[],
  pads: ReadonlyMap<string, ThermalPad>,
  candidates: readonly IslandMemberCandidate[],
): ThermalSpokes[] {
  const own = memberKeys.flatMap((key) => pads.get(key) ?? []);
  if (own.length === 0) return [];
  const keys = new Set(memberKeys);
  const members = candidates
    .filter(({ key }) => keys.has(key))
    .map((item) => {
      const outline = (item.poly[0] ?? []).map(([x, y]) => ({ x, y }));
      return { ...item, outline, box: boundsOfPoints(outline) };
    });
  return own.map(({ key, midGapRing }) => {
    const leadsOn = (outline: readonly PcbPointMm[]): boolean => {
      if (memberKeys.length < 2) return true;
      const box = boundsOfPoints(outline);
      const near = members.filter(
        (item) => item.key !== key && boundsMeet(item.box, box, CONNECT_EPS_MM),
      );
      return (
        // Quick for the pour itself, whose outline can have thousands of edges.
        near.some((item) => pointInPolygon(item.outline[0]!, outline)) ||
        islandMemberKeys([outline], near).length > 0
      );
    };
    const otherPads = members.filter((item) => item.pad && item.key !== key);
    const inOtherPad = (point: PcbPointMm): boolean =>
      otherPads.some(({ outline }) => pointInPolygon(point, outline));
    const spokes = countPourSpokes(island, midGapRing, leadsOn, inOtherPad);
    return {
      padKey: key,
      count:
        spokes === 0 ? 0 : spokes + countTraceSpokes(island, midGapRing, members),
    };
  });
}
