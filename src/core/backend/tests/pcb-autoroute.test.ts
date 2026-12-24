import { describe, expect, test } from "bun:test";
import type {
  DesignerPcbProjection,
  PcbBoardSettings,
  PcbNetClass,
  PcbPointMm,
  PcbTrace,
} from "../../../sdks/designer";
import { buildDrcContext } from "../../../shared/drc/drc-context";
import { runDrc } from "../../../shared/drc/drc-engine";
import type {
  AutorouteConnectionRecord,
  AutorouteRequest,
  AutorouteResult,
} from "../../../shared/pcb-routing/autoroute";
import {
  ALL,
  applied,
  pads,
  pin,
  rectOutline,
  route,
  timeless,
} from "./helpers/autoroute-fixtures";
import {
  board,
  boardWithRules,
  freeHole,
  pad,
  placement,
  projection,
  trace,
  via,
} from "./helpers/drc-fixtures";
import { boardZoneRow, keepoutRow } from "./helpers/pcb-zone-fixtures";

const MM = 1_000_000;

function onBoard(
  widthMm: number,
  heightMm: number,
  parts: Partial<DesignerPcbProjection>,
  settings: PcbBoardSettings = board(),
): DesignerPcbProjection {
  return projection({
    netNames: Object.fromEntries(
      Object.values(parts.padNets ?? {}).map((id) => [id, id]),
    ),
    ...parts,
    board: { ...settings, outline: rectOutline(widthMm, heightMm) },
  });
}

/** Two pads of net `a`, 20 mm apart on the top side. */
const pair = pads([
  { id: "A", net: "a", at: [-10, 0] },
  { id: "B", net: "a", at: [10, 0] },
]);

const box = (x0: number, y0: number, x1: number, y1: number): PcbPointMm[] => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

function only(result: AutorouteResult): AutorouteConnectionRecord {
  expect(result.connections).toHaveLength(1);
  return result.connections[0]!;
}

function unconnected(p: DesignerPcbProjection): number {
  return runDrc(p).violations.filter((v) => v.code === "UNCONNECTED_NET")
    .length;
}

/** Points along the tracks, close enough that nothing hides between them. */
function samples(
  traces: readonly PcbTrace[],
): Array<PcbPointMm & { layer: string }> {
  const out: Array<PcbPointMm & { layer: string }> = [];
  for (const t of traces) {
    for (let i = 1; i < t.pointsNm.length; i += 1) {
      const a = t.pointsNm[i - 1]!;
      const b = t.pointsNm[i]!;
      const n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 20_000) || 1;
      for (let k = 0; k <= n; k += 1) {
        out.push({
          x: (a.x + ((b.x - a.x) * k) / n) / MM,
          y: (a.y + ((b.y - a.y) * k) / n) / MM,
          layer: t.layer,
        });
      }
    }
  }
  return out;
}

const inside = (p: PcbPointMm, b: PcbPointMm[]): boolean =>
  p.x > b[0]!.x && p.x < b[2]!.x && p.y > b[0]!.y && p.y < b[2]!.y;

describe("one connection", () => {
  test("runs from pad centre to pad centre in whole nanometres", () => {
    const before = onBoard(30, 20, pair);
    const result = route(before);
    const record = only(result);
    expect(result.status).toBe("complete");
    expect(record).toMatchObject({
      netId: "a",
      status: "routed",
      directMm: 20,
      viaCount: 0,
      layers: ["F.Cu"],
    });
    expect(record.lengthMm).toBeCloseTo(20, 6);
    expect(result.traces.map((t) => t.pointsNm)).toEqual([
      [
        { x: -10 * MM, y: 0 },
        { x: 10 * MM, y: 0 },
      ],
    ]);
    expect(record.traceIds).toEqual(result.traces.map((t) => t.id));
    expect(unconnected(before)).toBe(1);
    expect(unconnected(applied(before, result))).toBe(0);
  });

  test("uses only 45 degree steps, away from the grid as well", () => {
    const before = onBoard(
      30,
      20,
      pads([
        { id: "A", net: "a", at: [-10.0337, -3.0121] },
        { id: "B", net: "a", at: [9.9713, 4.0459] },
      ]),
    );
    const result = route(before);
    expect(result.status).toBe("complete");
    const points = result.traces[0]!.pointsNm;
    expect(points[0]).toEqual({ x: -10_033_700, y: -3_012_100 });
    expect(points[points.length - 1]).toEqual({ x: 9_971_300, y: 4_045_900 });
    for (const t of result.traces) {
      t.pointsNm.slice(1).forEach((b, i) => {
        const a = t.pointsNm[i]!;
        // The stub from an off-grid pad centre stays inside the pad.
        if (i === 0 || i === t.pointsNm.length - 2) {
          if (Math.hypot(b.x - a.x, b.y - a.y) < 0.5 * MM) return;
        }
        const dx = Math.abs(b.x - a.x);
        const dy = Math.abs(b.y - a.y);
        expect(dx === 0 || dy === 0 || dx === dy).toBe(true);
        expect(Number.isInteger(b.x) && Number.isInteger(b.y)).toBe(true);
      });
    }
  });

  test("leaves a joined net alone", () => {
    const before = onBoard(30, 20, {
      ...pair,
      traces: [
        trace(
          "t",
          "a",
          [
            [-10, 0],
            [10, 0],
          ],
          { widthMm: 0.25 },
        ),
      ],
    });
    expect(route(before)).toMatchObject({
      status: "complete",
      connections: [],
    });
    const named = route(before, {
      connections: { kind: "pads", pairs: [{ from: pin("A"), to: pin("B") }] },
    });
    expect(only(named).status).toBe("already-connected");
    expect(named.traces).toEqual([]);
    const byNet = route(before, {
      connections: { kind: "nets", netIds: ["a"] },
    });
    expect(only(byNet)).toMatchObject({
      status: "already-connected",
      from: pin("A"),
      to: pin("B"),
    });
  });

  test("a net of one pin has no connection, open or made", () => {
    const before = projection({
      ...pads([
        { id: "A", net: "a", at: [-10, 0] },
        { id: "B", net: "b", at: [10, 0] },
      ]),
    });
    const connections = { kind: "nets" as const, netIds: ["a", "b"] };
    expect(route(before, { connections }).connections).toEqual([]);
  });

  test("grows a tree from existing copper", () => {
    const before = onBoard(30, 30, {
      ...pads([
        { id: "A", net: "a", at: [-10, 0] },
        { id: "B", net: "a", at: [10, 0] },
        { id: "C", net: "a", at: [0, 10] },
      ]),
      traces: [
        trace(
          "t",
          "a",
          [
            [-10, 0],
            [10, 0],
          ],
          { widthMm: 0.25 },
        ),
      ],
    });
    const result = route(before);
    expect(result.status).toBe("complete");
    // Straight down onto the track, not to one of the pads at its ends.
    expect(only(result).lengthMm).toBeCloseTo(10, 6);
    expect(unconnected(applied(before, result))).toBe(0);
  });
});

describe("what a route keeps away from", () => {
  test("a track keepout, on the layers it names", () => {
    const wall = box(-1, -8, 1, 8);
    const both = onBoard(30, 20, {
      ...pair,
      keepouts: [keepoutRow("k", ["F.Cu", "B.Cu"], wall)],
    });
    const around = route(both);
    expect(around.status).toBe("complete");
    expect(samples(around.traces).some((p) => inside(p, wall))).toBe(false);

    const top = onBoard(30, 20, {
      ...pair,
      keepouts: [keepoutRow("k", ["F.Cu"], wall)],
    });
    const under = route(top, { ...ALL, viaCostMm: 0.5 });
    expect(only(under)).toMatchObject({ status: "routed", viaCount: 2 });
    expect(under.vias.some((v) => inside(v.centerMm, wall))).toBe(false);
  });

  test("a cutout and the board edge", () => {
    const hole = box(-1, -8, 1, 6);
    const before = onBoard(30, 20, pair);
    before.board.cutouts = [
      {
        id: "c",
        shape: {
          kind: "contour",
          widthMm: 2,
          heightMm: 14,
          centerMm: { x: 0, y: -1 },
          start: hole[0]!,
          segments: [hole[1]!, hole[2]!, hole[3]!, hole[0]!].map((to) => ({
            type: "line",
            to,
          })),
        },
      },
    ];
    const result = route(before);
    expect(result.status).toBe("complete");
    const edge = before.board.designRules.clearance.copperToBoardEdgeMm;
    const reach = edge + result.traces[0]!.widthMm / 2 - 1e-6;
    for (const p of samples(result.traces)) {
      const dx = Math.max(Math.abs(p.x) - 1, 0);
      const dy = Math.max(Math.abs(p.y + 1) - 7, 0);
      expect(Math.hypot(dx, dy)).toBeGreaterThanOrEqual(reach);
      expect(Math.abs(p.x)).toBeLessThanOrEqual(15 - reach);
      expect(Math.abs(p.y)).toBeLessThanOrEqual(10 - reach);
    }
  });

  test("drilled holes: copper to hole, and hole to hole for vias", () => {
    const wall = box(-1, -20, 1, 20);
    const holes = Array.from({ length: 9 }, (_, i) =>
      freeHole(`h${i}`, { x: -5, y: -8 + i * 2 }, 1),
    );
    const before = onBoard(30, 20, {
      ...pair,
      keepouts: [keepoutRow("k", ["F.Cu"], wall)],
      freeHoles: holes,
    });
    const result = route(before);
    expect(only(result)).toMatchObject({ status: "routed", viaCount: 2 });
    const { clearance, minimums } = before.board.designRules;
    for (const h of holes) {
      for (const p of samples(result.traces)) {
        expect(
          Math.hypot(p.x - h.centerMm.x, p.y - h.centerMm.y),
        ).toBeGreaterThanOrEqual(
          h.drillMm / 2 +
            (clearance.copperToHoleMm ?? 0) +
            result.traces[0]!.widthMm / 2 -
            1e-6,
        );
      }
      for (const v of result.vias) {
        expect(
          Math.hypot(v.centerMm.x - h.centerMm.x, v.centerMm.y - h.centerMm.y),
        ).toBeGreaterThanOrEqual(
          (h.drillMm + v.drillMm) / 2 + (minimums.holeToHoleMm ?? 0) - 1e-6,
        );
      }
    }
  });

  test("avoid areas of the request, per layer", () => {
    const before = onBoard(30, 20, pair);
    const area = box(-2, -7, 2, 7);
    const shape = {
      kind: "rect" as const,
      minMm: area[0]!,
      maxMm: area[2]!,
    };
    const all = route(before, { ...ALL, avoidAreas: [{ shape }] });
    expect(all.status).toBe("complete");
    expect(samples(all.traces).some((p) => inside(p, area))).toBe(false);
    const top = route(before, {
      ...ALL,
      viaCostMm: 0.5,
      avoidAreas: [
        { shape: { kind: "polygon", pointsMm: area }, layers: ["F.Cu"] },
      ],
    });
    expect(top.status).toBe("complete");
    expect(
      samples(top.traces).some((p) => p.layer === "F.Cu" && inside(p, area)),
    ).toBe(false);
    expect(top.vias).toHaveLength(2);
  });

  test("a part in the way, with rotated oval and rounded pads", () => {
    const part = placement("U", {
      rotationDeg: 30,
      pads: Array.from({ length: 7 }, (_, i) =>
        pad(String(i + 1), { x: 0, y: -6 + i * 2 }, 1.8, 1, {
          shape: i % 2 ? "oval" : "roundrect",
          roundrectRatio: 0.25,
          layer: "F.Cu",
        }),
      ),
    });
    const before = onBoard(30, 20, {
      ...pair,
      placements: [...pair.placements!, part],
      padNets: {
        ...pair.padNets,
        ...Object.fromEntries(
          Array.from({ length: 7 }, (_, i) => [`U|${i + 1}`, "x"]),
        ),
      },
      netNames: { a: "a", x: "x" },
    });
    // The pads leave 1 mm between them: enough for 0.25 + 2 x 0.25.
    const result = route(before, {
      connections: { kind: "nets", netIds: ["a"] },
      layers: ["F.Cu"],
    });
    expect(only(result).status).toBe("routed");
    expect(only(result).lengthMm).toBeLessThan(23);
  });
});

describe("rules", () => {
  const base = board().netClasses[0]!;
  const wide: PcbNetClass = {
    ...base,
    id: "hv",
    name: "HV",
    clearanceMm: 1,
    traceWidthMm: 0.6,
  };

  test("two net classes side by side keep their own clearance and width", () => {
    const names = ["a", "b", "h", "c", "d"];
    const before = onBoard(
      40,
      20,
      pads(
        names.flatMap((net, i) => [
          { id: `${net}1`, net, at: [-15, 6 - i * 3] as [number, number] },
          { id: `${net}2`, net, at: [15, i * 3 - 6] as [number, number] },
        ]),
      ),
      boardWithRules({
        netClasses: [base, wide],
        perNetClassAssignments: { h: "hv" },
      }),
    );
    const result = route(before);
    expect(result.status).toBe("complete");
    const high = result.traces.filter((t) => t.netId === "h");
    const low = result.traces.filter((t) => t.netId !== "h");
    expect(new Set(high.map((t) => t.widthMm))).toEqual(new Set([0.6]));
    expect(new Set(low.map((t) => t.widthMm))).toEqual(
      new Set([base.traceWidthMm]),
    );
    expect(high.every((t) => t.netClassId === "hv")).toBe(true);
    let gap = Infinity;
    const highPoints = samples(high).filter((_, i) => i % 5 === 0);
    for (const p of samples(low).filter((_, i) => i % 5 === 0)) {
      for (const q of highPoints) {
        if (p.layer !== q.layer) continue;
        gap = Math.min(gap, Math.hypot(p.x - q.x, p.y - q.y));
      }
    }
    expect(gap - 0.3 - base.traceWidthMm / 2).toBeGreaterThanOrEqual(1 - 1e-3);
  });

  test("a gap wide enough for one class is closed for the other", () => {
    const wall = (id: string, y0: number, y1: number) =>
      trace(
        id,
        "w",
        [
          [0, y0],
          [0, y1],
        ],
        { widthMm: 0.25, layer: "F.Cu" },
      );
    const make = (cls?: string) =>
      onBoard(
        30,
        20,
        {
          ...pair,
          traces: [wall("w1", -9.3, -0.7), wall("w2", 0.7, 9.3)],
          netNames: { a: "a", w: "w" },
        },
        boardWithRules({
          netClasses: [base, wide],
          perNetClassAssignments: cls ? { a: cls } : {},
        }),
      );
    const request: AutorouteRequest = { ...ALL, layers: ["F.Cu"] };
    expect(route(make(), request).status).toBe("complete");
    const shut = only(route(make("hv"), request));
    expect(shut).toMatchObject({ status: "unrouted", reason: "no-path" });
    expect(shut.blockers!.map((b) => b.id)).toEqual(
      expect.arrayContaining(["w1", "w2"]),
    );
  });

  test("escapes a 0.5 mm pitch part", () => {
    const fine: PcbNetClass = {
      ...base,
      traceWidthMm: 0.15,
      clearanceMm: 0.15,
      viaDiameterMm: 0.5,
      viaDrillMm: 0.3,
    };
    const count = 16;
    const y = (i: number) => (i - (count - 1) / 2) * 0.5;
    const before = onBoard(
      40,
      40,
      {
        placements: [
          placement("U", {
            positionMm: { x: -8.013, y: 0.027 },
            pads: Array.from({ length: count }, (_, i) =>
              pad(String(i + 1), { x: 0, y: y(i) }, 1.5, 0.3, {
                layer: "F.Cu",
                shape: "roundrect",
                roundrectRatio: 0.25,
              }),
            ),
          }),
          placement("J", {
            positionMm: { x: 8, y: 0 },
            pads: Array.from({ length: count }, (_, i) =>
              pad(String(i + 1), { x: 0, y: y(i) * 4 }, 1, 1, {
                layer: "F.Cu",
              }),
            ),
          }),
        ],
        padNets: Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            [`U|${i + 1}`, `n${i}`],
            // Neighbours swapped, so half of them have to cross.
            [`J|${(i ^ 1) + 1}`, `n${i}`],
          ]).flat(),
        ),
      },
      boardWithRules({
        netClasses: [fine],
        clearance: {
          traceToTraceMm: 0.15,
          traceToPadMm: 0.15,
          traceToViaMm: 0.15,
          viaToViaMm: 0.15,
          padToPadMm: 0.15,
        },
        minimums: { traceWidthMm: 0.15, viaDiameterMm: 0.5, viaDrillMm: 0.3 },
      }),
    );
    const result = route(before);
    expect(result.status).toBe("complete");
    expect(result.connections).toHaveLength(count);
    expect(result.vias.length).toBeGreaterThan(0);
  });

  test("an override below a rule is refused, not raised", () => {
    const before = onBoard(30, 20, pair);
    const refused = (extra: Partial<AutorouteRequest>) => {
      const result = route(before, { ...ALL, ...extra });
      expect(result.status).toBe("none");
      expect(result.traces).toEqual([]);
      return result.refusals.map((r) => r.code);
    };
    expect(refused({ widthMm: 0.05 })).toEqual(["width-below-rule"]);
    expect(refused({ viaDiameterMm: 0.3 })).toContain(
      "via-diameter-below-rule",
    );
    expect(refused({ viaDrillMm: 0.1 })).toContain("via-drill-below-rule");
    expect(refused({ viaDiameterMm: 0.8, viaDrillMm: 0.75 })).toEqual([
      "via-annular-ring-below-rule",
    ]);
    const result = route(before, { ...ALL, widthMm: 0.8 });
    expect(result.traces[0]!.widthMm).toBe(0.8);
    expect(result.warnings).toEqual([]);
  });

  test("an override between the minimum and the class is used, with a warning", () => {
    const power: PcbNetClass = {
      ...board().netClasses[0]!,
      id: "power",
      name: "Power",
      traceWidthMm: 0.5,
      viaDiameterMm: 1,
      viaDrillMm: 0.5,
    };
    const settings = {
      netClasses: [board().netClasses[0]!, power],
      perNetClassAssignments: { a: "power" },
      minimums: {
        traceWidthMm: 0.15,
        viaDiameterMm: 0.6,
        viaDrillMm: 0.3,
        drillSizeMm: 0.3,
        annularRingMm: 0.13,
      },
    };
    // The second pad is on the other side, so the route needs a via.
    const parts = pads([
      { id: "A", net: "a", at: [-10, 0] },
      { id: "B", net: "a", at: [10, 0], b: true },
    ]);
    const thin = {
      ...ALL,
      widthMm: 0.2,
      viaDiameterMm: 0.7,
      viaDrillMm: 0.35,
    };
    const result = route(
      onBoard(30, 20, parts, boardWithRules(settings)),
      thin,
    );
    expect(result.refusals).toEqual([]);
    expect(result.status).toBe("complete");
    expect(result.traces.every((t) => t.widthMm === 0.2)).toBe(true);
    expect(result.vias.map((v) => [v.diameterMm, v.drillMm])).toEqual([
      [0.7, 0.35],
    ]);
    const asked = { netClassId: "power", netIds: ["a"] };
    expect(result.warnings).toMatchObject([
      { ...asked, code: "width-below-class", requestedMm: 0.2, nominalMm: 0.5 },
      { ...asked, code: "via-drill-below-class", nominalMm: 0.5 },
      { ...asked, code: "via-diameter-below-class", nominalMm: 1 },
    ]);
    expect(result.warnings[0]!.message).toContain("Power");

    // A board that calls the same finding an error has a minimum there.
    const strict = boardWithRules(settings);
    strict.drcSeverityOverrides = { NETCLASS_TRACE_WIDTH: "error" };
    const refused = route(onBoard(30, 20, parts, strict), thin);
    expect(refused.refusals).toMatchObject([
      { code: "width-below-rule", requiredMm: 0.5 },
    ]);
  });
});

describe("requests that cannot be read", () => {
  const before = onBoard(
    40,
    20,
    pads([
      { id: "A", net: "a", at: [-10, 0] },
      { id: "B", net: "a", at: [10, 0] },
      { id: "C", net: "c", at: [-10, 5] },
      { id: "D", net: "c", at: [10, 5] },
    ]),
  );
  const pairOf = (a: string, b: string): AutorouteRequest => ({
    connections: { kind: "pads", pairs: [{ from: pin(a), to: pin(b) }] },
  });
  const cases: Array<[string, AutorouteRequest]> = [
    ["unknown-net", { connections: { kind: "nets", netIds: ["nope"] } }],
    ["unknown-pad", pairOf("A", "Z")],
    ["pads-on-different-nets", pairOf("A", "C")],
    ["unknown-layer", { ...ALL, layers: ["In1.Cu"] }],
    [
      "waypoints-need-one-connection",
      { ...ALL, waypointsMm: [{ x: 0, y: 0 }] },
    ],
    [
      "invalid-area",
      { ...ALL, avoidAreas: [{ shape: { kind: "polygon", pointsMm: [] } }] },
    ],
    ["invalid-value", { ...ALL, viaCostMm: Number.NaN }],
  ];
  test.each(cases)("%s", (code, request) => {
    const result = route(before, request);
    expect(result.status).toBe("none");
    expect(result.connections).toEqual([]);
    expect(result.refusals.map((r) => r.code)).toEqual([code as never]);
  });

  test("selected and excluded nets", () => {
    const one = route(before, { connections: { kind: "nets", netIds: ["c"] } });
    expect(new Set(one.traces.map((t) => t.netId))).toEqual(new Set(["c"]));
    const rest = route(before, { ...ALL, excludeNetIds: ["c"] });
    expect(new Set(rest.traces.map((t) => t.netId))).toEqual(new Set(["a"]));
  });
});

describe("zones", () => {
  const spots: Array<[number, number]> = [
    [-20, 10],
    [20, 10],
    [-20, -10],
    [20, -10],
  ];
  const ground = pads([
    ...spots.map((at, i) => ({ id: `G${i}`, net: "GND", at })),
    { id: "A", net: "a", at: [-10, 0] },
    { id: "B", net: "a", at: [10, 0] },
  ]);

  test("joins pins to a plane by a short track and a via", () => {
    const before = onBoard(50, 30, {
      ...ground,
      zones: [boardZoneRow("B.Cu", "GND")],
    });
    const result = route(before);
    expect(result.status).toBe("complete");
    const mine = result.traces.filter((t) => t.netId === "GND");
    expect(result.vias.filter((v) => v.netId === "GND")).toHaveLength(4);
    expect(mine.every((t) => t.layer === "F.Cu")).toBe(true);
    for (const t of mine) {
      const [a, b] = [t.pointsNm[0]!, t.pointsNm[t.pointsNm.length - 1]!];
      expect(Math.hypot(a.x - b.x, a.y - b.y) / MM).toBeLessThan(2);
    }
    expect(unconnected(applied(before, result))).toBe(0);
  });

  test("keeps signals off the plane layer unless told it costs nothing", () => {
    const before = onBoard(50, 30, {
      ...ground,
      zones: [boardZoneRow("B.Cu", "GND")],
      keepouts: [keepoutRow("k", ["F.Cu"], box(-1, -6, 1, 6), { vias: false })],
    });
    const layersFor = (planeCostFactor: number) =>
      route(before, {
        connections: { kind: "nets", netIds: ["a"] },
        planeCostFactor,
        viaCostMm: 1,
      }).connections[0]!.layers;
    expect(layersFor(20)).toEqual(["F.Cu"]);
    expect(layersFor(0)).toContain("B.Cu");
  });

  // `a` runs through the plane from one end of the board to the other.
  const split = (): DesignerPcbProjection =>
    onBoard(30, 12, {
      ...pads([
        { id: "G0", net: "GND", at: [0, 4] },
        { id: "G1", net: "GND", at: [0, -4] },
        { id: "A", net: "a", at: [-14, 0] },
        { id: "B", net: "a", at: [14, 0] },
      ]),
      zones: [boardZoneRow("F.Cu", "GND")],
    });
  const across: AutorouteRequest = {
    connections: { kind: "nets", netIds: ["a"] },
  };

  test("does not cut a plane that it may not join again", () => {
    const before = split();
    expect(unconnected(before)).toBe(1);
    const result = route(before, {
      ...across,
      layers: ["F.Cu"],
      excludeNetIds: ["GND"],
    });
    expect(result.traces).toEqual([]);
    expect(only(result)).toMatchObject({
      netId: "a",
      status: "unrouted",
      reason: "plane-cut",
      blockers: [{ kind: "zone", netId: "GND", layer: "F.Cu" }],
    });
    // The cut would have opened GND; now only `a` is open, as before.
    expect(unconnected(applied(before, result))).toBe(1);
  });

  test("a pad on top and one below it are no way through the board", () => {
    // `a` cuts the pour on top; `c` cuts nothing and has to stay.
    const before = onBoard(30, 12, {
      ...pads([
        { id: "G0", net: "GND", at: [0, 4] },
        { id: "G1", net: "GND", at: [0, -4] },
        { id: "G2", net: "GND", at: [0, 4], b: true },
        { id: "G3", net: "GND", at: [0, -4], b: true },
        { id: "A", net: "a", at: [-14, 0] },
        { id: "B", net: "a", at: [14, 0] },
        { id: "C", net: "c", at: [-13, 4] },
        { id: "D", net: "c", at: [-9, 4] },
      ]),
      zones: [boardZoneRow("F.Cu", "GND"), boardZoneRow("B.Cu", "GND")],
    });
    const result = route(before, {
      connections: { kind: "nets", netIds: ["a", "c"] },
      layers: ["F.Cu"],
      excludeNetIds: ["GND"],
    });
    expect(result.connections.map((c) => [c.netId, c.status])).toEqual([
      ["a", "unrouted"],
      ["c", "routed"],
    ]);
  });

  test("joins them again when it may, with that net's own width", () => {
    const before = split();
    before.board.netClasses = [
      board().netClasses[0]!,
      { ...board().netClasses[0]!, id: "gnd", traceWidthMm: 0.4 },
    ];
    before.board.perNetClassAssignments = { GND: "gnd" };
    const result = route(before, { ...across, planeCostFactor: 0 });
    expect(result.status).toBe("complete");
    expect(unconnected(applied(before, result))).toBe(0);
    for (const t of result.traces) {
      expect(t.widthMm).toBe(t.netId === "GND" ? 0.4 : 0.25);
    }
    // Not asked for, so it says so in a record of its own.
    expect(result.connections.map((c) => [c.netId, c.status])).toEqual([
      ["a", "routed"],
      ["GND", "routed"],
    ]);
    expect(result.connections[1]!.traceIds.length).toBeGreaterThan(0);
  });
});

describe("why a connection was not made", () => {
  const top: AutorouteRequest = { ...ALL, layers: ["F.Cu"] };

  test("no-path: a wall from edge to edge", () => {
    const before = onBoard(30, 20, {
      ...pair,
      keepouts: [keepoutRow("k", ["F.Cu", "B.Cu"], box(-1, -20, 1, 20))],
    });
    const result = route(before);
    expect(result.status).toBe("none");
    const record = only(result);
    expect(record).toMatchObject({ status: "unrouted", reason: "no-path" });
    expect(record.blockers).toContainEqual(
      expect.objectContaining({ kind: "keepout", id: "k" }),
    );
    expect(record.reachedMm!.x).toBeLessThan(-0.9);
    expect(record.reachedMm!.x).toBeGreaterThan(-2);
  });

  test("pad-enclosed: a ring of foreign copper round the pad", () => {
    const ring = trace(
      "ring",
      "w",
      [
        [-11.2, -1.2],
        [-8.8, -1.2],
        [-8.8, 1.2],
        [-11.2, 1.2],
        [-11.2, -1.2],
      ],
      { widthMm: 0.25 },
    );
    const before = onBoard(30, 20, { ...pair, traces: [ring] });
    const record = only(route(before, top));
    expect(record).toMatchObject({
      status: "unrouted",
      reason: "pad-enclosed",
      blockers: [{ kind: "trace", id: "ring", netId: "w", layer: "F.Cu" }],
    });
  });

  test("pad-enclosed: says how wide a track would get out", () => {
    // A slot of 0.6 mm between two walls: 0.2 mm on either side leaves 0.2 mm.
    const walls = [0.3, -0.3].map((y) =>
      keepoutRow(
        `k${y}`,
        ["F.Cu"],
        y > 0 ? box(-9.2, y, -5, 20) : box(-9.2, -20, -5, y),
      ),
    );
    const before = onBoard(30, 20, {
      ...pair,
      keepouts: [
        ...walls,
        keepoutRow("back", ["F.Cu"], box(-20, -20, -10.8, 20)),
        keepoutRow("up", ["F.Cu"], box(-11, 0.8, -9, 20)),
        keepoutRow("down", ["F.Cu"], box(-11, -20, -9, -0.8)),
      ],
    });
    const record = only(route(before, { ...top, widthMm: 1 }));
    expect(record).toMatchObject({
      status: "unrouted",
      reason: "pad-enclosed",
      exit: { widthMm: 1 },
    });
    const { widestMm } = record.exit!;
    expect(widestMm).toBeGreaterThan(0.25);
    expect(widestMm).toBeLessThanOrEqual(0.6);
    expect(route(before, { ...top, widthMm: 0.25 }).status).toBe("complete");
  });

  test("pad-enclosed: a pad that is not on the board", () => {
    const before = onBoard(
      30,
      20,
      pads([
        { id: "A", net: "a", at: [-10, 0] },
        { id: "B", net: "a", at: [30, 0] },
      ]),
    );
    expect(only(route(before))).toMatchObject({
      reason: "pad-enclosed",
      blockers: [{ kind: "board-edge" }],
    });
  });

  test("a closed pad costs a look round it, not a search of the board", () => {
    const ring = box(-11.2, -1.2, -8.8, 1.2).map((p): [number, number] => [
      p.x,
      p.y,
    ]);
    const before = onBoard(80, 60, {
      ...pair,
      traces: [trace("ring", "w", [...ring, ring[0]!], { widthMm: 0.25 })],
    });
    for (const [from, to] of [
      ["A", "B"],
      ["B", "A"],
    ] as const) {
      const result = route(before, {
        ...top,
        connections: {
          kind: "pads",
          pairs: [{ from: pin(from), to: pin(to) }],
        },
      });
      expect(only(result).reason).toBe("pad-enclosed");
      expect(result.statistics.expansions).toBeLessThan(20_000);
    }
  });

  test("layer-not-allowed: an SMD pad on a layer the request leaves out", () => {
    const record = only(
      route(onBoard(30, 20, pair), { ...ALL, layers: ["B.Cu"] }),
    );
    expect(record).toMatchObject({
      status: "unrouted",
      reason: "layer-not-allowed",
    });
  });

  test("congested: two nets for a gap that takes one", () => {
    const before = onBoard(30, 20, {
      ...pads([
        { id: "A", net: "a", at: [-10, 3] },
        { id: "B", net: "a", at: [10, 3] },
        { id: "C", net: "c", at: [-10, -3] },
        { id: "D", net: "c", at: [10, -3] },
      ]),
      keepouts: [
        keepoutRow("k1", ["F.Cu"], box(-1, -20, 1, -0.3)),
        keepoutRow("k2", ["F.Cu"], box(-1, 0.3, 1, 20)),
      ],
    });
    const result = route(before, top);
    expect(result.status).toBe("partial");
    expect(result.connections.map((c) => c.status).sort()).toEqual([
      "routed",
      "unrouted",
    ]);
    const lost = result.connections.find((c) => c.status === "unrouted")!;
    const won = result.connections.find((c) => c.status === "routed")!;
    expect(lost.reason).toBe("congested");
    expect(lost.blockers).toMatchObject([
      { kind: "new-route", id: won.netId, layer: "F.Cu" },
    ]);
  });

  test("refused-by-drc: a width rule that only holds in part of the board", () => {
    const before = onBoard(
      30,
      20,
      pair,
      boardWithRules({
        drcRules: [
          {
            id: "r",
            name: "wide in the middle",
            enabled: true,
            priority: 1,
            scopes: [{ kind: "area", polygonMm: box(-3, -20, 3, 20) }],
            constraint: { kind: "trackWidth", minMm: 1 },
          },
        ],
      } as Parameters<typeof boardWithRules>[0]),
    );
    const record = only(route(before));
    expect(record.status).toBe("unrouted");
    expect(record.reason).toBe("refused-by-drc");
    expect(record.violationCodes!.length).toBeGreaterThan(0);
  });
});

describe("rip-up", () => {
  /** Net `w` walls the pads of `a` off from each other, edge to edge. */
  const walled = (): DesignerPcbProjection =>
    onBoard(30, 18, {
      ...pads([
        { id: "A", net: "a", at: [-10, 0] },
        { id: "B", net: "a", at: [10, 0] },
        { id: "W", net: "w", at: [0, 8] },
        { id: "V", net: "w", at: [0, -8] },
      ]),
      traces: [
        trace(
          "wall",
          "w",
          [
            [0, 8],
            [0, -8],
          ],
          { widthMm: 0.25 },
        ),
      ],
    });
  const request: AutorouteRequest = {
    connections: { kind: "nets", netIds: ["a"] },
    layers: ["F.Cu"],
  };

  test("removes nothing unless allowed, and names what is in the way", () => {
    for (const ripUp of [undefined, { netIds: ["a"] }]) {
      const result = route(walled(), { ...request, ...(ripUp && { ripUp }) });
      expect(result.removedTraceIds).toEqual([]);
      expect(only(result)).toMatchObject({
        status: "unrouted",
        reason: "no-path",
      });
      expect(only(result).blockers!.map((b) => b.id)).toContain("wall");
    }
  });

  test("moves an allowed net aside and connects it again", () => {
    const before = walled();
    const result = route(before, { ...request, ripUp: { netIds: ["w"] } });
    expect(result.status).toBe("complete");
    expect(result.removedTraceIds).toEqual(["wall"]);
    expect(new Set(result.traces.map((t) => t.netId))).toEqual(
      new Set(["a", "w"]),
    );
    expect(unconnected(applied(before, result))).toBe(0);
  });

  test("keeps the old copper when the ripped net could not come back", () => {
    const before = walled();
    // Closes the way round behind either pad of `a`.
    before.keepouts = [
      keepoutRow("left", ["F.Cu"], box(-15, -0.4, -10.8, 0.4)),
      keepoutRow("right", ["F.Cu"], box(10.8, -0.4, 15, 0.4)),
    ];
    const result = route(before, { ...request, ripUp: { netIds: ["w"] } });
    expect(result.removedTraceIds).toEqual([]);
    expect(unconnected(applied(before, result))).toBe(1);
  });

  test("routes a net anew when it is both selected and allowed", () => {
    const before = onBoard(30, 20, {
      ...pair,
      traces: [
        trace(
          "long",
          "a",
          [
            [-10, 0],
            [-10, 8],
            [10, 8],
            [10, 0],
          ],
          {
            widthMm: 0.25,
          },
        ),
      ],
      vias: [via("far", { netId: "a", center: { x: 0, y: 8 } })],
    });
    const result = route(before, { ...request, ripUp: "all" });
    expect(result.removedTraceIds).toEqual(["long"]);
    expect(result.removedViaIds).toEqual(["far"]);
    expect(only(result).lengthMm).toBeCloseTo(20, 6);
  });

  test("takes only what is in the way, and leaves stitching vias", () => {
    const stitches = [-8, 8].flatMap((y) =>
      [-12, -6, 6, 12].map((x) => ({
        ...via(`s${x},${y}`, { netId: "GND", center: { x, y } }),
        provenance: "manual" as const,
      })),
    );
    const bar = (id: string, layer: "F.Cu" | "B.Cu") =>
      trace(
        id,
        "GND",
        [
          [0, -9],
          [0, 9],
        ],
        { layer },
      );
    const before = onBoard(30, 20, {
      ...pair,
      netNames: { a: "a", GND: "GND" },
      traces: [
        bar("top", "F.Cu"),
        bar("bottom", "B.Cu"),
        trace("far", "GND", [
          [6, 8],
          [12, 8],
        ]),
      ],
      vias: stitches,
      zones: [boardZoneRow("F.Cu", "GND"), boardZoneRow("B.Cu", "GND")],
    });
    const result = route(before, { ...request, ripUp: "all" });
    expect(only(result).status).toBe("routed");
    expect(result.removedViaIds).toEqual([]);
    expect(result.removedTraceIds).toEqual(["top"]);
    expect(result.rippedNetIds).toEqual(["GND"]);
  });

  test("`all` with `all` keeps what is connected", () => {
    const before = onBoard(30, 20, {
      ...pair,
      traces: [
        trace("long", "a", [
          [-10, 0],
          [-10, 8],
          [10, 8],
          [10, 0],
        ]),
      ],
    });
    const result = route(before, { ...ALL, ripUp: "all" });
    expect(result.status).toBe("complete");
    expect(result.removedTraceIds).toEqual([]);
    expect(result.traces).toEqual([]);
  });

  test("a cancelled run never leaves a ripped net open", () => {
    const before = onBoard(30, 20, {
      ...pair,
      traces: [
        trace(
          "long",
          "a",
          [
            [-10, 0],
            [-10, 8],
            [10, 8],
            [10, 0],
          ],
          {
            widthMm: 0.25,
          },
        ),
      ],
    });
    const result = route(
      before,
      { ...request, ripUp: "all" },
      { shouldCancel: () => true },
    );
    expect(result.status).toBe("cancelled");
    expect(result.removedTraceIds).toEqual([]);
    expect(unconnected(applied(before, result))).toBe(0);
  });
});

describe("waypoints, layers, vias", () => {
  test("passes the waypoints in order", () => {
    const waypointsMm = [
      { x: -5, y: 6 },
      { x: 5, y: -6 },
    ];
    const result = route(onBoard(30, 20, pair), { ...ALL, waypointsMm });
    expect(result.status).toBe("complete");
    const path = samples(result.traces);
    const step = result.statistics.gridStepMm;
    const at = waypointsMm.map((w) =>
      path.findIndex((p) => Math.hypot(p.x - w.x, p.y - w.y) <= step),
    );
    expect(at[0]).toBeGreaterThan(0);
    expect(at[1]).toBeGreaterThan(at[0]!);
  });

  test("a waypoint that no track can pass is refused, by its index", () => {
    const before = onBoard(30, 20, {
      ...pair,
      keepouts: [keepoutRow("k", ["F.Cu", "B.Cu"], box(2, 2, 6, 6))],
    });
    const at = (...waypointsMm: PcbPointMm[]) => {
      const { status, refusals } = route(before, { ...ALL, waypointsMm });
      expect(status).toBe("none");
      return refusals.map((r) => [r.code, r.waypointIndex]);
    };
    const good = { x: -5, y: 5 };
    expect(at(good, { x: 100, y: 0 })).toEqual([["waypoint-outside-board", 1]]);
    expect(at(good, { x: 4, y: 4 })).toEqual([["waypoint-blocked", 1]]);
  });

  test("waypoints on one spot, or on the pads themselves, are one stop", () => {
    const spot = { x: 0, y: 5 };
    const result = route(onBoard(30, 20, pair), {
      ...ALL,
      waypointsMm: [
        { x: -10, y: 0 },
        spot,
        spot,
        { x: 0.01, y: 5 },
        { x: 10, y: 0 },
      ],
    });
    expect(result.status).toBe("complete");
    expect(only(result).lengthMm).toBeLessThan(26);
  });

  test("names the waypoint whose leg failed", () => {
    // The second waypoint lies in a yard that nothing leads into.
    const before = onBoard(30, 20, {
      ...pair,
      keepouts: [
        keepoutRow("w", ["F.Cu", "B.Cu"], box(2, 2, 2.5, 8)),
        keepoutRow("e", ["F.Cu", "B.Cu"], box(7.5, 2, 8, 8)),
        keepoutRow("s", ["F.Cu", "B.Cu"], box(2, 2, 8, 2.5)),
        keepoutRow("n", ["F.Cu", "B.Cu"], box(2, 7.5, 8, 8)),
      ],
    });
    const record = only(
      route(before, {
        ...ALL,
        waypointsMm: [
          { x: -5, y: 5 },
          { x: 5, y: 5 },
        ],
      }),
    );
    expect(record).toMatchObject({ status: "unrouted", waypointIndex: 1 });
    expect(record.blockers!.length).toBeGreaterThan(0);
    expect(record.blockers!.every((b) => b.kind === "keepout")).toBe(true);
  });

  test("uses the inner layers of a four-layer board", () => {
    const header = (id: string, x: number) =>
      placement(id, {
        positionMm: { x, y: 0 },
        pads: [
          pad("1", { x: 0, y: 0 }, 1.6, 1.6, {
            shape: "circle",
            drillDiameterMm: 0.9,
          }),
        ],
      });
    const before = onBoard(
      30,
      20,
      {
        placements: [header("A", -10), header("B", 10)],
        padNets: { "A|1": "a", "B|1": "a" },
        keepouts: [
          keepoutRow("k", ["F.Cu", "In1.Cu", "B.Cu"], box(-1, -20, 1, 20)),
        ],
      },
      boardWithRules({ layerCount: 4 }),
    );
    const result = route(before);
    expect(only(result)).toMatchObject({
      status: "routed",
      viaCount: 0,
      layers: ["In2.Cu"],
    });
    const smd = onBoard(
      30,
      20,
      { ...pair, keepouts: before.keepouts! },
      boardWithRules({ layerCount: 4 }),
    );
    const through = route(smd);
    expect(only(through)).toMatchObject({ status: "routed", viaCount: 2 });
    expect(only(through).layers).toContain("In2.Cu");
    expect(
      only(route(smd, { ...ALL, layers: ["F.Cu", "In1.Cu"] })).status,
    ).toBe("unrouted");
  });

  test("puts a via in a pad only when asked", () => {
    const before = onBoard(
      30,
      20,
      pads([
        { id: "A", net: "a", at: [-10, 0] },
        { id: "B", net: "a", at: [10, 0], b: true },
      ]),
    );
    const inPad = (r: AutorouteResult) =>
      r.vias.some(
        (v) =>
          Math.abs(Math.abs(v.centerMm.x) - 10) < 0.9 &&
          Math.abs(v.centerMm.y) < 0.9,
      );
    const normal = route(before);
    expect(only(normal)).toMatchObject({ status: "routed", viaCount: 1 });
    expect(inPad(normal)).toBe(false);
    const ring = trace(
      "ring",
      "w",
      [
        [-11.2, -1.2],
        [-8.8, -1.2],
        [-8.8, 1.2],
        [-11.2, 1.2],
        [-11.2, -1.2],
      ],
      { widthMm: 0.25 },
    );
    const closed = { ...before, traces: [ring] };
    expect(route(closed).status).toBe("none");
    const asked = route(closed, { ...ALL, allowViaInPad: true });
    expect(only(asked).status).toBe("routed");
    expect(inPad(asked)).toBe(true);
  });
});

describe("solder mask", () => {
  const maskFindings = (before: DesignerPcbProjection, r: AutorouteResult) =>
    runDrc(applied(before, r)).violations.filter(
      (v) => v.code === "FAB_MASK_TO_COPPER",
    ).length;
  const rules = boardWithRules({
    clearance: { traceToPadMm: 0.15, traceToViaMm: 0.15 },
    netClasses: [
      { ...board().netClasses[0]!, traceWidthMm: 0.2, clearanceMm: 0.15 },
    ],
  });
  /** Pads of `net`, 1.6 x 1.5 mm, in two rows with a lane of `gapMm`. */
  const lane = (gapMm: number, net: string | null): DesignerPcbProjection => {
    const ends = pads([
      { id: "A", net: "a", at: [-5, 0] },
      { id: "B", net: "a", at: [5, 0], b: true },
    ]);
    const rows = [-2, 0, 2].flatMap((x) =>
      [1, -1].map((side) =>
        placement(`X${x},${side}`, {
          positionMm: { x, y: (side * (gapMm + 1.5)) / 2 },
          pads: [pad("1", { x: 0, y: 0 }, 1.6, 1.5, { layer: "F.Cu" })],
        }),
      ),
    );
    return onBoard(
      20,
      10,
      {
        placements: [...ends.placements, ...rows],
        padNets: {
          ...ends.padNets,
          ...(net && Object.fromEntries(rows.map((r) => [`${r.id}|1`, net]))),
        },
      },
      rules,
    );
  };
  const only = (netId: string): AutorouteRequest => ({
    connections: { kind: "nets", netIds: [netId] },
  });

  test("no via lies in the mask opening of a pad, with a net or without", () => {
    for (const net of [null, "x"]) {
      const before = lane(1.1, net);
      const result = route(before, {
        ...only("a"),
        // The layer change has to happen in the lane.
        avoidAreas: [
          {
            shape: {
              kind: "polygon",
              pointsMm: box(-10, -5, -3, 5),
            },
            layers: ["B.Cu"],
          },
          {
            shape: { kind: "polygon", pointsMm: box(3, -5, 10, 5) },
            layers: ["F.Cu"],
          },
        ],
      });
      expect(maskFindings(before, result)).toBe(0);
    }
  });

  test("a track keeps off the mask openings where there is room", () => {
    // 0.155 mm beside the straight way: legal, but in the mask opening.
    const before = lane(0.51, null);
    before.placements = before.placements
      .filter((p) => !p.id.endsWith(",-1"))
      .map((p) => ({ ...p, layer: "F.Cu" }));
    const result = route(before, { ...only("a"), layers: ["F.Cu"] });
    expect(result.status).toBe("complete");
    expect(maskFindings(before, result)).toBe(0);
    expect(result.connections[0]!.lengthMm).toBeLessThan(10.5);
  });

  test("but takes the only way there is", () => {
    // 0.2 mm track and twice 0.15 mm: the lane fits the rules, not the mask.
    const before = lane(0.54, null);
    before.placements[1] = { ...before.placements[1]!, layer: "F.Cu" };
    before.keepouts = [
      keepoutRow("n", ["F.Cu"], box(-0.2, 1, 0.2, 5)),
      keepoutRow("s", ["F.Cu"], box(-0.2, -5, 0.2, -1)),
    ];
    const result = route(before, { ...only("a"), layers: ["F.Cu"] });
    expect(result.status).toBe("complete");
  });
});

describe("stopping", () => {
  const crowd = () => {
    const names = Array.from({ length: 10 }, (_, i) => `n${i}`);
    return onBoard(
      60,
      50,
      pads(
        names.flatMap((net, i) => [
          { id: `L${i}`, net, at: [-25, 20 - i * 4] as [number, number] },
          { id: `R${i}`, net, at: [25, i * 4 - 20] as [number, number] },
        ]),
      ),
    );
  };

  test("a cancel in the middle keeps legal copper and says so", () => {
    const before = crowd();
    let calls = 0;
    const whole = route(before, ALL, {
      shouldCancel: () => {
        calls += 1;
        return false;
      },
    });
    expect(whole.status).toBe("complete");
    let left = Math.floor(calls / 3);
    const result = route(before, ALL, { shouldCancel: () => (left -= 1) < 0 });
    expect(result.status).toBe("cancelled");
    expect(result.statistics.stoppedBy).toBe("cancelled");
    expect(result.connections).toHaveLength(10);
    const open = result.connections.filter((c) => c.status === "unrouted");
    expect(open.length).toBeGreaterThan(0);
    expect(open.length).toBeLessThan(10);
    expect(open.every((c) => c.reason === "cancelled")).toBe(true);
  });

  test("a time limit does the same", () => {
    let clock = 0;
    const hooks = { now: () => (clock += 1) };
    route(crowd(), ALL, hooks);
    const all = clock;
    clock = 0;
    const result = route(
      crowd(),
      { ...ALL, timeLimitMs: Math.floor(all / 3) },
      hooks,
    );
    expect(result.status).toBe("partial");
    expect(result.statistics.stoppedBy).toBe("time-limit");
    for (const c of result.connections) {
      if (c.status === "unrouted") expect(c.reason).toBe("time-limit");
    }
  });

  test("the same input gives the same output", () => {
    const [a, b] = [route(crowd()), route(crowd())];
    expect(timeless(a)).toEqual(timeless(b));
    expect(a.statistics.expansions).toBeGreaterThan(0);
  });

  test("the board handed in is not changed", () => {
    const before = crowd();
    const copy = structuredClone(before);
    route(before);
    expect(before).toEqual(copy);
    expect(() => buildDrcContext(before)).not.toThrow();
  });
});
