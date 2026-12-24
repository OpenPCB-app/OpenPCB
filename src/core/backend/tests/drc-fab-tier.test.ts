/**
 * Unit pins for the fabricator-capability codes, each independent of a golden's
 * other content (batch-DRC contract 06 §3 fab tier; preset values from
 * `fab-presets.ts`): `FAB_CLEARANCE`, `FAB_HOLE_TO_HOLE`, `FAB_PAD`,
 * `FAB_HOLE_TO_COPPER`, the tiers inside one footprint, and the rows that grow
 * with 2 oz copper.
 */
import { describe, expect, test } from "bun:test";
import { runDrc } from "../../../modules/designer/backend/drc/drc-engine";
import type {
  PcbBoardSettings,
  PcbPlacedPart,
} from "../../../sdks/designer";
import {
  copperWeightOn,
  FAB_PRESETS,
  fabPresetOn,
} from "../../../shared/drc/fab-presets";
import {
  boardWithRules,
  codes,
  freeHole,
  pad,
  placement,
  projection,
  trace,
  via,
} from "./helpers/drc-fixtures";

/** A board whose own clearances are far below every fab row. */
function permissive(
  fabricator: PcbBoardSettings["fabricator"],
  electrical?: PcbBoardSettings["designRules"]["electrical"],
): PcbBoardSettings {
  const base = boardWithRules({
    fabricator,
    layerCount: fabricator === "jlcpcb_4l" ? 4 : 2,
    clearance: {
      traceToTraceMm: 0.02,
      traceToPadMm: 0.02,
      traceToViaMm: 0.02,
      padToPadMm: 0.02,
      viaToViaMm: 0.02,
      copperToHoleMm: 0.1,
    },
    minimums: { traceWidthMm: 0.05, annularRingMm: 0.05 },
  });
  return {
    ...base,
    netClasses: base.netClasses.map((c) => ({ ...c, clearanceMm: 0.02 })),
    designRules: {
      ...base.designRules,
      ...(electrical ? { electrical } : {}),
    },
  };
}

const NETS = { n1: "A", n2: "B" };

describe("DRC fab tier (jlcpcb_2l)", () => {
  test("FAB_CLEARANCE: gap passes the board rule but fails the fab minimum", () => {
    // Board rule relaxed to 0.05 mm; jlcpcb_2l's minClearanceMm is 0.1 mm.
    // Two 0.2 mm traces with a 0.08 mm edge gap: 0.08 >= 0.05 (board rule OK),
    // 0.08 < 0.1 (fab floor fails) -> FAB_CLEARANCE, not TRACE_TO_TRACE_CLEARANCE.
    const report = runDrc(
      projection({
        board: boardWithRules({
          fabricator: "jlcpcb_2l",
          clearance: { traceToTraceMm: 0.05 },
          // The default net class's own 0.25 mm clearanceMm would otherwise
          // dominate (required = max(board rule, class)) and mask the fab
          // tier behind an ordinary TRACE_TO_TRACE_CLEARANCE.
          netClasses: [
            {
              id: "default",
              name: "Default",
              traceWidthMm: 0.2,
              clearanceMm: 0.05,
              viaDiameterMm: 0.8,
              viaDrillMm: 0.4,
              color: "#ccc",
              defaultViaProtection: "tented",
            },
          ],
        }),
        netNames: { n1: "A", n2: "B" },
        traces: [
          trace("a", "n1", [[0, 0], [10, 0]]),
          trace("b", "n2", [[0, 0.28], [10, 0.28]]),
        ],
      }),
    );
    expect(codes(report)).toContain("FAB_CLEARANCE");
    expect(codes(report)).not.toContain("TRACE_TO_TRACE_CLEARANCE");
  });

  test("FAB_HOLE_TO_HOLE: gap passes the board rule but fails jlcpcb_2l's PTH/NPTH floor", () => {
    // Board holeToHoleMm default 0.25 mm; jlcpcb_2l's holeToHolePthMm is
    // 0.45 mm. Two 0.6 mm-drill free holes 1.0 mm apart (center-to-center):
    // edge gap 0.4 mm — passes 0.25, fails 0.45 -> FAB_HOLE_TO_HOLE only.
    const report = runDrc(
      projection({
        board: boardWithRules({ fabricator: "jlcpcb_2l" }),
        freeHoles: [
          freeHole("h1", { x: 0, y: 0 }, 0.6),
          freeHole("h2", { x: 1.0, y: 0 }, 0.6),
        ],
      }),
    );
    expect(codes(report)).toContain("FAB_HOLE_TO_HOLE");
    expect(codes(report)).not.toContain("HOLE_TO_HOLE");
  });

  test("holes that run into each other overlap; they are not a negative distance apart", () => {
    const report = runDrc(
      projection({
        board: boardWithRules({ minimums: { holeToHoleMm: 0.25 } }),
        freeHoles: [
          freeHole("h1", { x: 0, y: 0 }, 3.2),
          freeHole("h2", { x: 1, y: 0 }, 1),
        ],
      }),
    );
    const found = report.violations.find((v) => v.code === "HOLE_TO_HOLE")!;
    expect(found.message).toBe("Holes overlap by 1.100 mm (min 0.250 mm)");
    expect(found.measuredMm).toBeCloseTo(-1.1, 9);
  });

  test("FAB_PAD: via pad diameter below jlcpcb_2l's minPadMm", () => {
    // jlcpcb_2l minPadMm is 0.25 mm; a 0.2 mm via pad fails it (and also the
    // board's own 0.8 mm minimum, which always fires first when tighter —
    // this test only asserts FAB_PAD is present, not that it fires alone).
    const report = runDrc(
      projection({
        board: boardWithRules({ fabricator: "jlcpcb_2l" }),
        vias: [via("v1", { netId: "n1", diameterMm: 0.2, drillMm: 0.15 })],
      }),
    );
    expect(codes(report)).toContain("FAB_PAD");
  });
});

describe("inside one footprint", () => {
  const TWO = { "U1|1": "n1", "U1|2": "n2" };
  const twoPads = (gapMm: number, number = "2"): PcbPlacedPart =>
    placement("U1", {
      pads: [
        pad("1", { x: 0, y: 0 }, 0.3, 1),
        pad(number, { x: 0.3 + gapMm, y: 0 }, 0.3, 1),
      ],
    });
  const run = (part: PcbPlacedPart, padNets: Record<string, string> = TWO) =>
    codes(
      runDrc(
        projection({
          board: boardWithRules({ fabricator: "jlcpcb_2l" }),
          netNames: NETS,
          placements: [part],
          padNets,
        }),
      ),
    ).filter((c) => /CLEARANCE|HOLE/.test(c));

  test("a gap the fab cannot etch is reported, the board's own rule is not", () => {
    // 0.25 mm board rule, 0.1 mm at JLCPCB.
    expect(run(twoPads(0.08))).toEqual(["FAB_CLEARANCE"]);
    expect(run(twoPads(0.1))).toEqual([]);
    // Unconnected pins are copper too.
    expect(run(twoPads(0.08), {})).toEqual(["FAB_CLEARANCE"]);
  });

  test("ordinary 0.4 and 0.5 mm pitch rows are clean at every fabricator", () => {
    // Pitch and pad width of QFN / QFP / DFN land patterns: 0.15 mm is the
    // narrowest of these gaps.
    const rows = [[0.4, 0.2], [0.4, 0.25], [0.5, 0.25], [0.5, 0.3]] as const;
    for (const [pitch, width] of rows) {
      const pads = Array.from({ length: 12 }, (_, i) =>
        pad(String(i + 1), { x: i * pitch, y: 0 }, width, 0.9),
      );
      for (const preset of Object.values(FAB_PRESETS)) {
        const report = runDrc(
          projection({
            board: boardWithRules({ fabricator: preset.id }),
            placements: [placement("U1", { pads })],
            netNames: Object.fromEntries(pads.map((p) => [`n${p.number}`, p.number])),
            padNets: Object.fromEntries(pads.map((p) => [`U1|${p.number}`, `n${p.number}`])),
          }),
        );
        expect(codes(report)).not.toContain("FAB_CLEARANCE");
      }
    }
  });

  test("two shapes of one pin are one pad", () => {
    expect(run(twoPads(0.08, "1"), {})).toEqual([]);
  });

  test("two holes closer than the fab drills are reported, the board's own rule is not", () => {
    const holes = (gapMm: number): PcbPlacedPart =>
      placement("U1", {
        pads: ["1", "2"].map((n, i) =>
          pad(n, { x: i * (0.6 + gapMm), y: 0 }, 0.7, 0.7, {
            shape: "circle",
            drillDiameterMm: 0.6,
          }),
        ),
      });
    // 0.2 mm: below the board's 0.25 and the fab's 0.45.
    expect(run(holes(0.2))).toContain("FAB_HOLE_TO_HOLE");
    expect(run(holes(0.2))).not.toContain("HOLE_TO_HOLE");
    expect(run(holes(0.45))).not.toContain("FAB_HOLE_TO_HOLE");
  });

  test("thermal vias drawn as pads of one pin take the via row", () => {
    // QFN-16-1EP_3x3mm_P0.5mm_EP1.7x1.7mm_ThermalVias: 0.3 mm drills, 0.55 mm
    // pitch. JLCPCB: 0.2 mm between via holes, 0.45 mm between pad holes.
    const vias = (pitchMm: number, numbers: [string, string] = ["17", "17"]) =>
      placement("U1", {
        pads: numbers.map((n, i) =>
          pad(n, { x: i * pitchMm, y: 0 }, 0.5, 0.5, { shape: "circle", drillDiameterMm: 0.3 }),
        ),
      });
    expect(run(vias(0.55), {})).toEqual([]);
    expect(run(vias(0.45), {})).toEqual(["FAB_HOLE_TO_HOLE"]);
    // Pads without a number are not one pin.
    expect(run(vias(0.55, ["", ""]), {})).toContain("FAB_HOLE_TO_HOLE");
  });
});

describe("FAB_HOLE_TO_COPPER (jlcpcb_2l: via 0.20, plated 0.28, non-plated 0.20)", () => {
  const rows = (parts: Parameters<typeof projection>[0]) =>
    runDrc(
      projection({
        board: permissive("jlcpcb_2l"),
        netNames: NETS,
        ...parts,
      }),
    ).violations.filter((v) => v.code === "FAB_HOLE_TO_COPPER");
  /** A trace whose near edge is `edgeMm` above the origin. */
  const above = (edgeMm: number, netId = "n2") => [
    trace("t", netId, [
      [-3, edgeMm + 0.1],
      [3, edgeMm + 0.1],
    ]),
  ];

  test("a via hole: the ring does not hide the drill", () => {
    // Drill 0.4, ring 0.05: the copper is 0.14 away, the wall 0.19.
    const vias = [via("v", { netId: "n1", diameterMm: 0.5, drillMm: 0.4 })];
    const [found] = rows({ vias, traces: above(0.39) });
    expect(found).toMatchObject({
      severity: "warning",
      requiredMm: 0.2,
      layer: "F.Cu",
      locationMm: { x: 0, y: 0 },
    });
    expect(found!.measuredMm).toBeCloseTo(0.19, 9);
    expect(rows({ vias, traces: above(0.4) })).toEqual([]);
    // Copper of the hole's own net may sit where it likes.
    expect(rows({ vias, traces: above(0.39, "n1") })).toEqual([]);
  });

  test("a component hole takes the plated row, moved by its drill offset", () => {
    const at = (drillOffsetMm?: { x: number; y: number }) => ({
      placements: [
        placement("J1", {
          pads: [
            pad("1", { x: 0, y: 0 }, 1.2, 1.2, {
              shape: "circle",
              drillDiameterMm: 0.8,
              ...(drillOffsetMm ? { drillOffsetMm } : {}),
            }),
          ],
        }),
      ],
      padNets: { "J1|1": "n1" },
      traces: above(0.72),
    });
    // Ring 0.2 + gap 0.12 = 0.32; an offset of 0.1 leaves 0.22.
    expect(rows(at())).toEqual([]);
    const [found] = rows(at({ x: 0, y: 0.1 }));
    expect(found!.requiredMm).toBe(0.28);
    expect(found!.measuredMm).toBeCloseTo(0.22, 9);
  });

  test("a non-plated hole: only where the board asks for less than the fab", () => {
    const freeHoles = [freeHole("h", { x: 0, y: 0 }, 1)];
    const [found] = rows({ freeHoles, traces: above(0.65) });
    expect(found!.requiredMm).toBe(0.2);
    expect(found!.measuredMm).toBeCloseTo(0.15, 9);
    expect(rows({ freeHoles, traces: above(0.7) })).toEqual([]);
  });

  test("one report per pair: a gap the clearance tier reports is not repeated", () => {
    const vias = [via("v", { netId: "n1", diameterMm: 0.5, drillMm: 0.4 })];
    const report = runDrc(
      projection({
        board: permissive("jlcpcb_2l"),
        netNames: NETS,
        vias,
        traces: above(0.33),
      }),
    );
    expect(codes(report)).toContain("FAB_CLEARANCE");
    expect(codes(report)).not.toContain("FAB_HOLE_TO_COPPER");
  });

  test("no row without a source: PCBWay and a custom fabricator", () => {
    for (const fabricator of ["pcbway_std", "custom"] as const) {
      const report = runDrc(
        projection({
          board: permissive(fabricator),
          netNames: NETS,
          vias: [via("v", { netId: "n1", diameterMm: 0.5, drillMm: 0.4 })],
          traces: above(0.39),
        }),
      );
      expect(codes(report)).not.toContain("FAB_HOLE_TO_COPPER");
    }
  });
});

describe("copper weight", () => {
  test("inner copper reads the fabricator's stack-up, never the outer weight", () => {
    expect(copperWeightOn("In1.Cu", permissive("jlcpcb_4l"))).toEqual({
      oz: 0.5,
      declared: false,
    });
    const heavy = permissive("jlcpcb_4l", { copperWeightOz: 2 });
    expect(copperWeightOn("F.Cu", heavy)).toEqual({ oz: 2, declared: true });
    expect(copperWeightOn("In1.Cu", heavy).oz).toBe(0.5);
    expect(
      copperWeightOn("In1.Cu", permissive("jlcpcb_4l", { innerCopperWeightOz: 1 })),
    ).toEqual({ oz: 1, declared: true });
    expect(copperWeightOn("In1.Cu", permissive("custom"))).toEqual({
      oz: 1,
      declared: false,
    });
  });

  test("2 oz copper takes the 2 oz rows on its own layers only", () => {
    const heavy = permissive("jlcpcb_4l", { copperWeightOz: 2 });
    const pair = (layer: "F.Cu" | "In1.Cu") => [
      trace("a", "n1", [[0, 0], [10, 0]], { widthMm: 0.12, layer }),
      trace("b", "n2", [[0, 0.24], [10, 0.24]], { widthMm: 0.12, layer }),
    ];
    const run = (board: PcbBoardSettings, layer: "F.Cu" | "In1.Cu") =>
      codes(
        runDrc(projection({ board, netNames: NETS, traces: pair(layer) })),
      ).filter((c) => c.startsWith("FAB_"));
    // 0.12 mm width and gap: fine at 1 oz (0.09), too fine at 2 oz (0.15).
    expect(run(heavy, "F.Cu").sort()).toEqual([
      "FAB_CLEARANCE",
      "FAB_TRACE_WIDTH",
      "FAB_TRACE_WIDTH",
    ]);
    expect(run(heavy, "In1.Cu")).toEqual([]);
    expect(run(permissive("jlcpcb_4l"), "F.Cu")).toEqual([]);
    expect(fabPresetOn("F.Cu", heavy)!.maskDamMm).toBe(0.2);
  });

  test("copper on every layer answers to the heaviest one", () => {
    // Two via barrels 0.12 mm apart: only the 2 oz inner layers forbid it.
    const run = (electrical: Parameters<typeof permissive>[1]) =>
      runDrc(
        projection({
          board: permissive("jlcpcb_4l", electrical),
          netNames: NETS,
          vias: [
            via("a", { netId: "n1", diameterMm: 0.6, drillMm: 0.3 }),
            via("b", {
              netId: "n2",
              center: { x: 0.72, y: 0 },
              diameterMm: 0.6,
              drillMm: 0.3,
            }),
          ],
        }),
      )
        .violations.filter((v) => v.code === "FAB_CLEARANCE")
        .map((v) => [v.layer, v.requiredMm]);
    expect(run({ copperWeightOz: 1, innerCopperWeightOz: 1 })).toEqual([]);
    expect(run({ copperWeightOz: 1, innerCopperWeightOz: 2 })).toEqual([
      ["In1.Cu", 0.15],
    ]);
  });

  test("a fabricator without 2 oz figures keeps its own rows", () => {
    expect(
      fabPresetOn("F.Cu", permissive("pcbway_std", { copperWeightOz: 2 })),
    ).toEqual(fabPresetOn("F.Cu", permissive("pcbway_std")));
  });
});
