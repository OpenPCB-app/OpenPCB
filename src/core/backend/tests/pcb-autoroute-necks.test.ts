import { describe, expect, test } from "bun:test";
import type {
  DesignerPcbProjection,
  PcbNetClass,
  PcbTrace,
} from "../../../sdks/designer";
import { runDrc } from "../../../shared/drc/drc-engine";
import { requiredTraceWidthMm } from "../../../shared/drc/ipc2221-spacing";
import type { AutorouteResult } from "../../../shared/pcb-routing/autoroute";
import {
  ALL,
  applied,
  planeBoard,
  rectOutline,
  route,
  timeless,
} from "./helpers/autoroute-fixtures";
import {
  board,
  boardWithRules,
  codes,
  pad,
  placement,
  projection,
} from "./helpers/drc-fixtures";

const COUNT = 8;
const standard: PcbNetClass = {
  ...board().netClasses[0]!,
  traceWidthMm: 0.2,
  clearanceMm: 0.2,
  viaDiameterMm: 0.6,
  viaDrillMm: 0.3,
};
const power = { ...standard, id: "power", name: "Power", traceWidthMm: 0.5 };

/**
 * U has pads of 1.5 x 0.3 mm, J of 1 x 1 mm with room for any track. The nets
 * n0 to n7 join them one to one.
 */
function fanout(
  opts: {
    powerNets?: number[];
    pitchMm?: number;
    rotationDeg?: number;
    fineEnds?: boolean;
    power?: Partial<PcbNetClass>;
    minWidthMm?: number;
    clearanceMm?: number;
  } = {},
): DesignerPcbProjection {
  const { powerNets = [3], pitchMm = 0.5, minWidthMm = 0.15 } = opts;
  const { clearanceMm = 0.2 } = opts;
  const pins = Array.from({ length: COUNT }, (_, i) => i);
  const fine = pins.map((i) =>
    pad(String(i + 1), { x: 0, y: (i - 3.5) * pitchMm }, 1.5, 0.3, {
      layer: "F.Cu",
    }),
  );
  const roomy = pins.map((i) =>
    pad(String(i + 1), { x: 0, y: (i - 3.5) * 2 }, 1, 1, { layer: "F.Cu" }),
  );
  return projection({
    board: {
      ...boardWithRules({
        netClasses: [
          { ...standard, clearanceMm },
          { ...power, clearanceMm, ...opts.power },
        ],
        perNetClassAssignments: Object.fromEntries(
          powerNets.map((n) => [`n${n}`, "power"]),
        ),
        clearance: {
          traceToTraceMm: clearanceMm,
          traceToPadMm: clearanceMm,
          traceToViaMm: clearanceMm,
          viaToViaMm: clearanceMm,
          padToPadMm: clearanceMm,
        },
        minimums: {
          traceWidthMm: minWidthMm,
          viaDiameterMm: 0.6,
          viaDrillMm: 0.3,
          drillSizeMm: 0.3,
          annularRingMm: 0.13,
        },
      }),
      outline: rectOutline(30, 20),
    },
    placements: [
      placement("U", {
        positionMm: { x: -6.013, y: 0.027 },
        rotationDeg: opts.rotationDeg ?? 0,
        pads: fine,
      }),
      placement("J", {
        positionMm: { x: 8, y: 0 },
        pads: opts.fineEnds ? fine : roomy,
      }),
    ],
    netNames: Object.fromEntries(pins.map((i) => [`n${i}`, `n${i}`])),
    padNets: Object.fromEntries(
      pins.flatMap((i) => [
        [`U|${i + 1}`, `n${i}`],
        [`J|${i + 1}`, `n${i}`],
      ]),
    ),
  });
}

const onlyNets = (...nets: number[]) => ({
  connections: { kind: "nets" as const, netIds: nets.map((n) => `n${n}`) },
});

const lengthMm = ({ pointsNm }: PcbTrace): number =>
  pointsNm
    .slice(1)
    .reduce(
      (sum, p, i) =>
        sum + Math.hypot(p.x - pointsNm[i]!.x, p.y - pointsNm[i]!.y) / 1e6,
      0,
    );

const widths = (result: AutorouteResult, netId: string): number[] =>
  [
    ...new Set(
      result.traces.filter((t) => t.netId === netId).map((t) => t.widthMm),
    ),
  ].sort((a, b) => a - b);

/** The findings that a narrow track, or the wide one behind it, can cause. */
const widthFindings = (
  before: DesignerPcbProjection,
  result: AutorouteResult,
) =>
  codes(runDrc(applied(before, result))).filter((code) =>
    [
      "NETCLASS_TRACE_WIDTH",
      "TRACE_CURRENT_WIDTH",
      "TRACE_WIDTH_MIN",
      "FAB_TRACE_WIDTH",
      "FAB_MASK_TO_COPPER",
    ].includes(code),
  );

describe("a track wider than the way out of its pad", () => {
  test("leaves on a short narrow piece and goes on at full width", () => {
    const before = fanout();
    const result = route(before);
    expect(result.status).toBe("complete");
    expect(result.necks).toHaveLength(1);
    const neck = result.necks[0]!;
    expect(neck).toMatchObject({
      netId: "n3",
      padId: "U|4",
      layer: "F.Cu",
      fullWidthMm: 0.5,
      positionMm: { x: -6.013, y: -0.223 },
    });
    expect(neck.currentWidthMm).toBeUndefined();
    // Between pads 0.2 mm away on each side, 0.3 mm is all that fits.
    expect(neck.widthMm).toBe(0.3);
    expect(widths(result, "n3")).toEqual([0.3, 0.5]);
    // The pads end 0.75 mm from the centre. A 0.5 mm track fits from 0.283 mm
    // behind that on (0.45 mm from the corners of the neighbours at ±0.35 mm).
    const trace = result.traces.find((t) => t.id === neck.traceId)!;
    expect(lengthMm(trace)).toBeCloseTo(neck.lengthMm, 9);
    expect(neck.lengthMm).toBeGreaterThan(1.03);
    expect(neck.lengthMm).toBeLessThan(1.1);
    // The nets with a thinner class need none.
    expect(widths(result, "n2")).toEqual([0.2]);
    expect(widthFindings(before, result)).toEqual([]);
    // The record of the connection has every piece.
    const record = result.connections.find((c) => c.netId === "n3")!;
    expect(record.traceIds).toContain(neck.traceId);
  });

  test("is no wider than the mask openings of the pads beside it allow", () => {
    // By the clearance alone 0.5 mm would fit between the pads 0.35 mm away.
    const before = fanout({ clearanceMm: 0.1, power: { traceWidthMm: 0.8 } });
    const result = route(before, onlyNets(3));
    expect(result.status).toBe("complete");
    expect(result.necks.map((n) => n.widthMm)).toEqual([0.3]);
    expect(widthFindings(before, result)).toEqual([]);
  });

  test("at both ends, for two nets side by side, and for a whole row", () => {
    const both = fanout({ fineEnds: true });
    const joined = route(both, onlyNets(3));
    expect(joined.status).toBe("complete");
    expect(joined.necks.map((n) => n.padId).sort()).toEqual(["J|4", "U|4"]);
    expect(widthFindings(both, joined)).toEqual([]);
    for (const powerNets of [
      [3, 4],
      [0, 1, 2, 3, 4, 5, 6, 7],
    ]) {
      const before = fanout({ powerNets });
      const result = route(before);
      expect(result.status).toBe("complete");
      // The outer pins can leave sideways at full width.
      expect(result.necks.length).toBeGreaterThanOrEqual(powerNets.length - 2);
      expect(widthFindings(before, result)).toEqual([]);
    }
  });

  test("on a part that is turned by 45 or 90 degrees", () => {
    for (const rotationDeg of [45, 90]) {
      const before = fanout({ rotationDeg });
      const result = route(before, onlyNets(3));
      expect(result.status).toBe("complete");
      expect(result.necks).toHaveLength(1);
      expect(widthFindings(before, result)).toEqual([]);
    }
  });

  test("has no narrow piece where the full width fits", () => {
    const result = route(fanout({ pitchMm: 0.8 }), onlyNets(3));
    expect(result.status).toBe("complete");
    expect(result.necks).toEqual([]);
    expect(widths(result, "n3")).toEqual([0.5]);
  });

  test("stays closed when only less than the minimum fits", () => {
    const result = route(fanout({ minWidthMm: 0.35 }), onlyNets(3));
    expect(result.necks).toEqual([]);
    expect(result.connections[0]).toMatchObject({
      status: "unrouted",
      reason: "pad-enclosed",
      exit: { widthMm: 0.5 },
    });
    expect(result.connections[0]!.exit!.widestMm).toBeLessThan(0.35);
  });

  test("stays closed on a board that makes the class width an error", () => {
    const strict = fanout();
    strict.board.drcSeverityOverrides = { NETCLASS_TRACE_WIDTH: "error" };
    const result = route(strict, onlyNets(3));
    expect(result.necks).toEqual([]);
    expect(result.connections[0]!.reason).toBe("pad-enclosed");
  });

  test("says when the narrow piece is below what the current needs", () => {
    const currentA = 1.8;
    const needs = requiredTraceWidthMm(currentA, 10, 1, false);
    expect(needs).toBeGreaterThan(0.5);
    const before = fanout({ power: { currentA } });
    const result = route(before, onlyNets(3));
    expect(result.status).toBe("complete");
    const [neck] = result.necks;
    expect(neck!.widthMm).toBe(0.3);
    expect(neck!.currentWidthMm).toBeGreaterThanOrEqual(needs);
    expect(Math.max(...widths(result, "n3"))).toBeGreaterThanOrEqual(needs);
    // The check for the current knows no neck and keeps the finding.
    expect(widthFindings(before, result)).toEqual(["TRACE_CURRENT_WIDTH"]);
    before.board.drcSeverityOverrides = { TRACE_CURRENT_WIDTH: "error" };
    expect(route(before, onlyNets(3)).connections[0]!.reason).toBe(
      "pad-enclosed",
    );
  });

  test("the same board gives the same necks", () => {
    const run = () => timeless(route(fanout({ powerNets: [2, 3, 4] })));
    expect(run()).toEqual(run());
  });
});

test("a track wider than its via keeps clear of the others beside the via", () => {
  const before = fanout({ powerNets: [3, 4] });
  const result = route(before, { ...ALL, widthMm: 1 });
  expect(result.vias.length).toBeGreaterThan(0);
  const reasons = result.connections.map((c) => c.reason);
  expect(reasons).not.toContain("refused-by-drc");
});

test("a pad between two grid nodes is joined, also where the lead shows in a mask opening", () => {
  const result = route(planeBoard(13, 0.4), {
    connections: { kind: "nets", netIds: ["N32"] },
  });
  expect(result.status).toBe("complete");
});
