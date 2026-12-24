import { describe, expect, test } from "bun:test";
import type {
  DesignerPcbProjection,
  PcbBoardSettings,
  PcbTrace,
} from "../../../sdks/designer";
import { buildDrcContext } from "../../../shared/drc/drc-context";
import { runDrc } from "../../../shared/drc/drc-engine";
import { checkPendingCopper } from "../../../shared/drc/legality";
import {
  board,
  boardWithRules,
  codes,
  pad,
  placement,
  projection,
  trace,
} from "./helpers/drc-fixtures";

const standard = { ...board().netClasses[0]!, clearanceMm: 0.2 };
const power = {
  ...standard,
  id: "power",
  name: "Power",
  traceWidthMm: 0.5,
};

/** Five pads in a row, 1.5 mm long; the power net has the one in the middle. */
function scene(
  tracks: PcbTrace[],
  opts: { pitchMm?: number; settings?: Partial<PcbBoardSettings> } = {},
): DesignerPcbProjection {
  const { pitchMm = 0.5 } = opts;
  return projection({
    board: {
      ...boardWithRules({
        netClasses: [standard, power],
        perNetClassAssignments: { P: "power" },
        clearance: { traceToPadMm: 0.2, padToPadMm: 0.2 },
        minimums: { traceWidthMm: 0.15 },
      }),
      ...opts.settings,
    },
    placements: [
      placement("U", {
        pads: [1, 2, 3, 4, 5].map((n) =>
          pad(String(n), { x: (n - 3) * pitchMm, y: 0 }, 0.3, 1.5, {
            layer: "F.Cu",
          }),
        ),
      }),
      placement("R", {
        positionMm: { x: 0, y: 8 },
        pads: [pad("1", { x: 0, y: 0 }, 1, 1, { layer: "F.Cu" })],
      }),
    ],
    netNames: { P: "P", a: "a", b: "b", c: "c", d: "d" },
    padNets: {
      "U|1": "a",
      "U|2": "b",
      "U|3": "P",
      "U|4": "c",
      "U|5": "d",
      "R|1": "P",
    },
    traces: tracks,
  });
}

const narrow = (points: Array<[number, number]>, widthMm = 0.3): PcbTrace =>
  trace("t", "P", points, { widthMm });

/** Whether batch DRC, and the live check of the same track, report the width. */
function reported(...args: Parameters<typeof scene>): boolean {
  const found = codes(runDrc(scene(...args))).includes("NETCLASS_TRACE_WIDTH");
  const [tracks, opts] = args;
  const live = checkPendingCopper(
    buildDrcContext(scene([], opts)),
    { traces: tracks, vias: [] },
    { ignoredRuleClasses: [], waivedIds: [] },
  );
  expect(live.some((v) => v.code === "NETCLASS_TRACE_WIDTH")).toBe(found);
  return found;
}

describe("a track narrower than its class at a crowded pad", () => {
  // The neighbours end at y = 0.75. 0.5 mm needs 0.45 mm from their corners at
  // x = ±0.35, so it fits from y = 1.033 on; the neck may go on to y = 1.356.
  test("is no finding from the pad to where the full width fits", () => {
    expect(
      reported([
        narrow([
          [0, 0],
          [0, 1.04],
        ]),
      ]),
    ).toBe(false);
    expect(
      reported([
        narrow([
          [0, 1.04],
          [0, 0],
        ]),
      ]),
    ).toBe(false);
    expect(
      reported([
        narrow([
          [0, 0],
          [0, 0.9],
          [0.1, 1],
        ]),
      ]),
    ).toBe(false);
  });

  test("is one when it runs on, and the track behind a neck is one", () => {
    expect(
      reported([
        narrow([
          [0, 0],
          [0, 1.35],
        ]),
      ]),
    ).toBe(false);
    expect(
      reported([
        narrow([
          [0, 0],
          [0, 1.36],
        ]),
      ]),
    ).toBe(true);
    expect(
      reported([
        narrow([
          [0, 0],
          [0, 7],
        ]),
      ]),
    ).toBe(true);
    const neck = narrow([
      [0, 0],
      [0, 1.04],
    ]);
    const wide = trace(
      "w",
      "P",
      [
        [0, 1.04],
        [0, 7],
      ],
      { widthMm: 0.5 },
    );
    const thin = { ...wide, widthMm: 0.4 };
    expect(reported([neck, wide])).toBe(false);
    expect(reported([neck, thin])).toBe(true);
  });

  test("is one where the full width fits, or where no pad of the net is", () => {
    expect(
      reported(
        [
          narrow([
            [0, 0],
            [0, 1.04],
          ]),
        ],
        { pitchMm: 1 },
      ),
    ).toBe(true);
    expect(
      reported([
        narrow([
          [0, 8],
          [0, 7],
        ]),
      ]),
    ).toBe(true);
    expect(
      reported([
        narrow([
          [0, 0.8],
          [0, 1.04],
        ]),
      ]),
    ).toBe(true);
  });

  test("is one along the other pads of the row", () => {
    const along = (x: number) => [
      narrow(
        [
          [0, 0],
          [0, 1.1],
          [x, 1.1],
        ],
        0.2,
      ),
    ];
    expect(reported(along(0.5))).toBe(false);
    expect(reported(along(1.2))).toBe(true);
  });

  test("is one on a board that makes the class width an error", () => {
    const settings = {
      drcSeverityOverrides: { NETCLASS_TRACE_WIDTH: "error" as const },
    };
    expect(
      reported(
        [
          narrow([
            [0, 0],
            [0, 1.04],
          ]),
        ],
        { settings },
      ),
    ).toBe(true);
  });

  test("still has to keep the board's minimum", () => {
    const found = codes(
      runDrc(
        scene([
          narrow(
            [
              [0, 0],
              [0, 1.04],
            ],
            0.12,
          ),
        ]),
      ),
    );
    expect(found).toContain("TRACE_WIDTH_MIN");
    expect(found).not.toContain("NETCLASS_TRACE_WIDTH");
  });
});
