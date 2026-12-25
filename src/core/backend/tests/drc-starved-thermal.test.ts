/**
 * `STARVED_THERMAL` (copper-pour contract 04 §6, §10): the bridges a thermal pad
 * keeps in the FINISHED pour, not the ones that were planned.
 */
import { describe, expect, test } from "bun:test";

import type {
  DesignerPcbProjection,
  PcbTrace,
  PcbZone,
} from "../../../sdks/designer";
import { runDrc } from "../../../shared/drc/drc-engine";
import {
  board,
  boardWithRules,
  pad,
  placement,
  projection,
  trace,
  via,
} from "./helpers/drc-fixtures";
import { boardZoneRow, polygonZoneRow } from "./helpers/pcb-zone-fixtures";

/** A foreign trace across the relief, or past it, on one side of the pad. */
function blocker(index: number, reachMm = 1.45, halfMm = 0.9): PcbTrace {
  const [c, s] = [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
  ][index]! as [number, number];
  return trace(`block${index}`, "sig", [
    [reachMm * c - halfMm * s, reachMm * s + halfMm * c],
    [reachMm * c + halfMm * s, reachMm * s - halfMm * c],
  ]);
}

function thermalBoard(parts: {
  traces?: PcbTrace[];
  zones?: PcbZone[];
  shape?: "circle" | "rect";
  rotationDeg?: number;
  far?: boolean;
}): DesignerPcbProjection {
  const pin = pad("1", { x: 0, y: 0 }, 1.7, 1.7, {
    shape: parts.shape ?? "rect",
    drillDiameterMm: 1,
  });
  return projection({
    netNames: { gnd: "GND", sig: "SIG" },
    placements: [
      placement("J1", { pads: [pin], rotationDeg: parts.rotationDeg ?? 0 }),
      ...(parts.far === false
        ? []
        : [placement("J2", { positionMm: { x: 12, y: 0 }, pads: [pin] })]),
    ],
    padNets: { "J1|1": "gnd", "J2|1": "gnd" },
    traces: parts.traces ?? [],
    zones: parts.zones ?? [
      boardZoneRow("F.Cu", "gnd", { padConnection: "thermal" }),
    ],
  });
}

const starved = (proj: DesignerPcbProjection) =>
  runDrc(proj).violations.filter((v) => v.code === "STARVED_THERMAL");

describe("STARVED_THERMAL", () => {
  test.each([
    [0, 0],
    [1, 0],
    [2, 0],
    [3, 1],
    // Nothing is left to count: that is an open, not a thin joint.
    [4, 0],
  ])("%i of 4 spokes blocked reports %i pad(s)", (blocked, reported) => {
    const proj = thermalBoard({
      traces: Array.from({ length: blocked }, (_, i) => blocker(i)),
    });
    expect(starved(proj)).toHaveLength(reported);
    const open = runDrc(proj).violations.some(
      (v) => v.code === "UNCONNECTED_NET",
    );
    expect(open).toBe(blocked === 4);
  });

  test("the report names the pad, the layer and the count, as a warning", () => {
    const [found] = starved(
      thermalBoard({ traces: [blocker(0), blocker(1), blocker(2)] }),
    );
    expect(found).toMatchObject({
      severity: "warning",
      layer: "F.Cu",
      locationMm: { x: 0, y: 0 },
      anchors: [
        { kind: "pad", placementId: "J1", padNumber: "1" },
        { kind: "zone" },
      ],
    });
    expect(found!.message).toContain("Only 1 thermal spoke");
    expect(found!.message).toContain("GND");
  });

  // As KiCad does: in a row of pins the neighbours are beside, above and below.
  test("the spokes of a round pad run between its four neighbours", () => {
    const traces = [0, 1, 2, 3].map((i) => blocker(i, 1.9, 0.3));
    for (const [shape, open] of [
      ["circle", false],
      ["rect", true],
    ] as const) {
      const codes = runDrc(thermalBoard({ traces, shape })).violations.map(
        (v) => v.code,
      );
      expect(codes.includes("UNCONNECTED_NET")).toBe(open);
      expect(codes).not.toContain("STARVED_THERMAL");
    }
  });

  test("a turned rectangular pad is counted in its own frame", () => {
    const proj = thermalBoard({ rotationDeg: 45 });
    expect(starved(proj)).toEqual([]);
  });

  test("a trace drawn across the relief is a spoke, one on a spoke is not another", () => {
    const blocked = [blocker(0), blocker(1), blocker(2)];
    const across = trace("own", "gnd", [
      [0, 0],
      [3, 3],
    ]);
    expect(starved(thermalBoard({ traces: [...blocked, across] }))).toEqual([]);
    const onSpoke = trace("own", "gnd", [
      [0, 0],
      [0, -3],
    ]);
    expect(
      starved(thermalBoard({ traces: [...blocked, onSpoke] })),
    ).toHaveLength(1);
  });

  test("another zone of the net that joins the pad without a relief settles it", () => {
    const patch = polygonZoneRow("patch", "F.Cu", "gnd", [
      { x: -0.8, y: -4 },
      { x: 0.8, y: -4 },
      { x: 0.8, y: 0 },
      { x: -0.8, y: 0 },
    ]);
    const proj = thermalBoard({
      traces: [blocker(0), blocker(1), blocker(2)],
      zones: [
        boardZoneRow("F.Cu", "gnd", { padConnection: "thermal" }),
        patch,
      ],
    });
    expect(starved(proj)).toEqual([]);
  });

  // The trace stays clear of the relief. Its halo cuts the spoke off further
  // out: 1.9 mm leaves a stub behind, 2.4 mm leaves the pour a way around.
  test.each([
    [1.9, 1],
    [2.4, 0],
  ])("spokes that end at the halo of a trace %f mm away: %i report(s)", (reach, reported) => {
    const traces = [0, 1, 2].map((i) => blocker(i, reach, 1.6));
    expect(starved(thermalBoard({ traces }))).toHaveLength(reported);
  });

  test("dead ends alone are no joint: a via carries the pad", () => {
    const joined = thermalBoard({
      traces: [blocker(0), blocker(1), blocker(2), blocker(3, 1.9, 1.6)],
      zones: [
        boardZoneRow("F.Cu", "gnd", { padConnection: "thermal" }),
        boardZoneRow("B.Cu", "gnd"),
      ],
    });
    expect(starved({ ...joined, vias: [via("v", { netId: "gnd", center: { x: 0.6, y: 0 } })] })).toEqual([]);
  });

  /** A thermal via at the end of a narrow exposed pad, both pin 1. */
  const exposedPad = (blocked: readonly number[]): DesignerPcbProjection =>
    projection({
      netNames: { gnd: "GND", sig: "SIG" },
      placements: [
        placement("U1", {
          pads: [
            pad("1", { x: 0, y: 0 }, 0.8, 1.7, { layer: "F.Cu" }),
            pad("1", { x: 0, y: 0.6 }, 0.5, 0.5, { shape: "circle", drillDiameterMm: 0.2 }),
          ],
        }),
        placement("J2", {
          positionMm: { x: 12, y: 0 },
          pads: [pad("1", { x: 0, y: 0 }, 1.7, 1.7, { shape: "circle", drillDiameterMm: 1 })],
        }),
      ],
      padNets: { "U1|1": "gnd", "J2|1": "gnd" },
      traces: blocked.map((i) => blocker(i)),
      zones: [boardZoneRow("F.Cu", "gnd", { padConnection: "thermal" })],
    });

  test("a thermal via hangs on its exposed pad, not on its own relief", () => {
    expect(starved(exposedPad([]))).toEqual([]);
    // One spoke is left of the exposed pad. What the via counts inside it is no help.
    expect(starved(exposedPad([0, 1, 2])).map((v) => v.locationMm)).toEqual([{ x: 0, y: 0 }]);
  });

  // 0.5 mm pitch: the relief of a pad reaches over the spokes of the next one.
  test("the relief of a neighbour on the same net does not cut a spoke", () => {
    const row = ["sig", "gnd", "gnd", "gnd", "sig"];
    const proj = projection({
      board: boardWithRules({
        clearance: { traceToTraceMm: 0.15, traceToPadMm: 0.15, pourToCopperMm: 0.3 },
        minimums: { traceWidthMm: 0.15 },
        netClasses: board().netClasses.map((c) => ({ ...c, clearanceMm: 0.15 })),
      }),
      netNames: { gnd: "GND", sig: "SIG" },
      placements: [
        placement("U1", {
          pads: row.map((_, i) =>
            pad(String(i + 1), { x: 0, y: i * 0.5 }, 1.4, 0.28, { layer: "F.Cu" }),
          ),
        }),
        placement("J1", {
          positionMm: { x: 12, y: 0 },
          pads: [pad("1", { x: 0, y: 0 }, 1.7, 1.7, { drillDiameterMm: 1 })],
        }),
      ],
      padNets: {
        ...Object.fromEntries(row.map((net, i) => [`U1|${i + 1}`, net])),
        "J1|1": "gnd",
      },
      zones: [
        boardZoneRow("F.Cu", "gnd", {
          padConnection: "thermal",
          thermal: { gapMm: 0.3, spokeWidthMm: 0.3 },
        }),
      ],
    });
    const open = runDrc(proj).violations.filter(
      (v) => v.code === "UNCONNECTED_NET" && v.message.includes("GND"),
    );
    expect(open).toEqual([]);
  });

  test("spokes that end in the relief of the pad opposite do not join two pads", () => {
    const proj = projection({
      board: boardWithRules({
        clearance: { traceToTraceMm: 0.15, traceToPadMm: 0.15, pourToCopperMm: 0.2 },
        minimums: { traceWidthMm: 0.15 },
        netClasses: board().netClasses.map((c) => ({ ...c, clearanceMm: 0.15 })),
      }),
      netNames: { gnd: "GND", sig: "SIG" },
      placements: [
        placement("U1", {
          pads: [
            pad("1", { x: -2.45, y: -0.25 }, 0.85, 0.28, { layer: "F.Cu" }),
            pad("2", { x: -2.45, y: 0.25 }, 0.85, 0.28, { layer: "F.Cu" }),
            pad("3", { x: 0, y: 0 }, 3.2, 3.2, { layer: "F.Cu" }),
          ],
        }),
      ],
      padNets: { "U1|1": "gnd", "U1|2": "sig", "U1|3": "gnd" },
      zones: [
        polygonZoneRow("gnd", "F.Cu", "gnd", [
          { x: -6, y: -3 },
          { x: -0.5, y: -3 },
          { x: -0.5, y: 3 },
          { x: -6, y: 3 },
        ], {
          padConnection: "thermal",
          thermal: { gapMm: 0.25, spokeWidthMm: 0.3 },
        }),
      ],
    });
    const codes = runDrc(proj).violations.map((v) => v.code);
    expect(codes).not.toContain("COPPER_CONNECTION_WIDTH");
    expect(codes).toContain("UNCONNECTED_NET");
  });

  test("copper that reaches no other item is not a joint", () => {
    const proj = thermalBoard({
      far: false,
      traces: [blocker(0), blocker(1), blocker(2)],
    });
    expect(starved(proj)).toEqual([]);
  });
});
