/**
 * Island membership goes through an edge index. This holds it to the plain
 * definition (01 §3): the copper areas overlap, or run within ε of each other.
 */
import { describe, expect, test } from "bun:test";
import type { PcbPointMm } from "../../../sdks";
import { copperTouch, pointToIslandDistance } from "../../../shared/pcb-connectivity/touch";
import { polylineToRingEdgeDistance, ringToRingEdgeDistance } from "../../../shared/pcb-geometry/pcb-clearance-geometry";
import { boundsOfPoints } from "../../../shared/pcb-geometry/region-rings";
import { CONNECT_EPS_MM } from "../../../shared/pcb-geometry/tolerance";
import { intersection, polyToPathsD } from "../../../shared/rendering/copper-fill/copper-geometry-kernel";
import { buildCopperFillIslands, type CopperFillPourParams } from "../../../shared/rendering/copper-fill/copper-fill-geometry";
import { islandMemberKeys, type IslandMemberCandidate } from "../../../shared/rendering/copper-fill/island-members";
import { pad, placement, via } from "./helpers/drc-fixtures";

type Ring = Array<[number, number]>;

function plainKeys(rings: PcbPointMm[][], candidates: readonly IslandMemberCandidate[]): string[] {
  const touches = ({ poly, disc, segment }: IslandMemberCandidate) => {
    if (disc) return pointToIslandDistance(disc.center, rings) <= disc.radiusMm + CONNECT_EPS_MM;
    if (segment) {
      const reach = segment.halfWidthMm + CONNECT_EPS_MM;
      return [segment.a, segment.b].some((end) => pointToIslandDistance(end, rings) <= reach) ||
        rings.some((ring) => polylineToRingEdgeDistance([segment.a, segment.b], ring) <= reach);
    }
    const outer = poly[0]!.map(([x, y]) => ({ x, y }));
    return intersection(rings, polyToPathsD(poly)).length > 0 || rings.some((ring) => ringToRingEdgeDistance(outer, ring) <= CONNECT_EPS_MM);
  };
  return [...new Set(candidates.filter(touches).map((item) => item.key))].sort();
}

function dice(seed: number) {
  let state = seed;
  const next = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const between = (low: number, high: number) => low + next() * (high - low);
  /** Half of the values sit on a coarse grid, so edges meet exactly. */
  const at = (low: number, high: number) => { const step = next() < 0.5 ? 0.25 : 1e-4; return Math.round(between(low, high) / step) * step; };
  return { next, between, at, pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]! };
}

const rect = (x: number, y: number, width: number, height: number, degrees = 0): Ring => {
  const [cos, sin] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
  return ([[-1, -1], [1, -1], [1, 1], [-1, 1]] as Ring).map(([u, v]) => [x + (u * width * cos - v * height * sin) / 2, y + (u * width * sin + v * height * cos) / 2]);
};

/** A real pour with holes, spokes and slivers, from the fill itself. */
function poured(seed: number) {
  const { next, at, between, pick } = dice(seed);
  const placements = Array.from({ length: 14 }, (_, index) => placement(`P${index}`, { reference: `P${index}`, positionMm: { x: at(-9, 9), y: at(-9, 9) },
    rotationDeg: pick([0, 45, 90, 17]), pads: [pad("1", { x: -0.8, y: 0 }, 0.8, 1, { shape: pick(["rect", "circle", "roundrect"] as const) }), pad("2", { x: 0.8, y: 0 }, 0.8, 1)] }));
  const params: CopperFillPourParams = { layer: "F.Cu", layerCount: 2, outline: { kind: "rect", widthMm: 20, heightMm: 20, centerMm: { x: 0, y: 0 } }, placements,
    traces: [], vias: Array.from({ length: 5 }, (_, index) => via(`v${index}`, { netId: next() < 0.5 ? "GND" : "N", center: { x: at(-9, 9), y: at(-9, 9) } })),
    pourNetId: "GND", padNetIds: new Map(placements.flatMap(({ id }) => [[`${id}|1`, "GND"], [`${id}|2`, "N"]] as Array<[string, string]>)),
    clearanceMm: pick([0.1, 0.25]), clearanceForItem: () => 0, copperToBoardEdgeMm: 0.3, minIslandAreaMm2: 0, padConnection: pick(["solid", "thermal"] as const) };
  const result = buildCopperFillIslands(params);
  expect(result.status).toBe("ok");
  const candidates: IslandMemberCandidate[] = Array.from({ length: 120 }, (_, index) => {
    const [x, y, size] = [at(-11, 11), at(-11, 11), between(0.1, 3)];
    const kind = pick(["pad", "ring", "disc", "segment"] as const);
    const poly: Ring[] = kind === "ring" ? [rect(x, y, size * 3, size * 3), rect(x, y, size * 2, size * 2).reverse()] : [rect(x, y, size, between(0.1, 3), pick([0, 30, 45]))];
    return { key: `${kind}${index}`, poly, ...(kind === "disc" ? { disc: { center: { x, y }, radiusMm: size / 2 } } : {}),
      ...(kind === "segment" ? { segment: { a: { x, y }, b: { x: at(-11, 11), y: at(-11, 11) }, halfWidthMm: 0.1 } } : {}) };
  });
  return { islands: result.islands, candidates };
}

describe("island membership through the edge index", () => {
  test("agrees with the plain definition on random pours", () => {
    let members = 0;
    for (let seed = 1; seed <= 25; seed += 1) {
      const { islands, candidates } = poured(seed);
      for (const { rings } of islands) {
        const keys = islandMemberKeys(rings, candidates);
        expect({ seed, keys }).toEqual({ seed, keys: plainKeys(rings, candidates) });
        members += keys.length;
      }
    }
    expect(members).toBeGreaterThan(1_000);
  }, 60_000);

  test("a pad around a whole island is joined, a frame around it is not", () => {
    const rings = [rect(0, 0, 1, 1).map(([x, y]) => ({ x, y }))];
    const whole = { key: "pad", poly: [rect(0, 0, 4, 4)] };
    const frame = { key: "frame", poly: [rect(0, 0, 4, 4), rect(0, 0, 3, 3).reverse()] };
    expect(islandMemberKeys(rings, [whole, frame])).toEqual(["pad"]);
  });

  test("a pad in the middle of a hole stays out, one on the hole's edge is in", () => {
    const rings = [rect(0, 0, 10, 10), rect(0, 0, 4, 4).reverse()].map((ring) => ring.map(([x, y]) => ({ x, y })));
    expect(islandMemberKeys(rings, [{ key: "middle", poly: [rect(0, 0, 1, 1)] }, { key: "edge", poly: [rect(1.5, 0, 1, 1)] }, { key: "outside", poly: [rect(9, 0, 1, 1)] }])).toEqual(["edge"]);
  });
});

describe("islands of two zones through the edge index", () => {
  type Rings = readonly (readonly PcbPointMm[])[];
  const joined = (a: Rings, b: Rings) => {
    const item = (rings: Rings, pourIndex: number) => ({ kind: "pour" as const, key: `${pourIndex}`, netId: "GND", layer: "F.Cu" as const,
      pourIndex, rings, memberKeys: new Set<string>(), bounds: boundsOfPoints(rings[0]!) });
    return copperTouch(item(a, 0), item(b, 1));
  };
  const moved = (rings: Rings, x: number, y: number) => rings.map((ring) => ring.map((p) => ({ x: p.x + x, y: p.y + y })));

  test("agrees with the plain definition on random pours", () => {
    const count = { joined: 0, apart: 0 };
    for (let seed = 1; seed <= 40; seed += 1) {
      const { at } = dice(seed);
      const islands = poured(seed).islands.map(({ rings }) => rings);
      for (const a of islands)
        for (const other of islands) {
          const b = moved(other, at(-20, 20), at(-20, 20));
          const plain = a[0]!.some((p) => pointToIslandDistance(p, b) === 0) || b[0]!.some((p) => pointToIslandDistance(p, a) === 0) ||
            a.some((ring) => b.some((next) => ringToRingEdgeDistance(ring, next) <= CONNECT_EPS_MM));
          expect({ seed, joined: joined(a, b) }).toEqual({ seed, joined: plain });
          count[plain ? "joined" : "apart"] += 1;
        }
    }
    expect(Math.min(count.joined, count.apart)).toBeGreaterThan(20);
  }, 60_000);

  test("two large planes side by side are told apart at once", () => {
    const comb = Array.from({ length: 6_000 }, (_, i) => ({ x: (i >> 1) * 0.01, y: ((i + 1) >> 1) % 2 }));
    const plane = [[...comb, { x: 30, y: -5 }, { x: 0, y: -5 }]];
    const start = performance.now();
    expect(joined(plane, plane.map((ring) => ring.map(({ x, y }) => ({ x, y: 2.01 - y }))))).toBe(false);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
