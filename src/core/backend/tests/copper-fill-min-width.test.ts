/**
 * No copper of a zone fill joins two parts through less than its minimum width,
 * unless a pad, track or via of the net joins them too (contract 04 §7).
 */
import { describe, expect, test } from "bun:test";
import type { DesignerPcbProjection, PcbZone } from "../../../sdks/designer";
import { zonePourNets } from "../../../shared/pcb-areas";
import { buildCopperRecords } from "../../../shared/pcb-connectivity/copper-records";
import { ensureCcwRing } from "../../../shared/pcb-geometry/ring-utils";
import {
  buildDiscRing,
  buildTraceSegmentStadium,
} from "../../../shared/rendering/copper-fill/copper-fill-trace-geometry";
import {
  erodeWithTolerance,
  intersection,
  union,
} from "../../../shared/rendering/copper-fill/copper-geometry-kernel";
import {
  groupComponents,
  SHAPE_ARC_TOLERANCE_MM,
} from "../../../shared/rendering/copper-fill/copper-shape-kernel";
import { buildProjectionPours } from "../../../shared/rendering/copper-fill/projection-pours";
import { rectOutline } from "./helpers/autoroute-fixtures";
import { board, freePad, projection, trace } from "./helpers/drc-fixtures";
import { boardZoneRow } from "./helpers/pcb-zone-fixtures";
import { edited, seeded, zonedBoard } from "./helpers/zoned-board";

const poursOf = (pcb: DesignerPcbProjection) =>
  buildProjectionPours(
    { ...pcb, padNets: pcb.padNets ?? {} },
    { nets: zonePourNets(pcb.board, pcb.netNames) },
  );

const CLEARANCE_MM = 0.5;
const MIN_WIDTH_MM = 0.3;
/** The fill keeps 0.01 mm more than the clearance on each side (contract 04 §3.1). */
const MARGINS_MM = 0.02;

/** A GND plane that two walls of another net leave `waistMm` wide in the middle. */
function hourglass(waistMm: number): DesignerPcbProjection {
  const widthMm = 0.6;
  const end = (widthMm + waistMm + MARGINS_MM) / 2 + CLEARANCE_MM;
  const wall = (id: string, side: 1 | -1) =>
    trace(id, "sig", [[0, side * end], [0, side * 5]], { widthMm, layer: "F.Cu" });
  return projection({
    board: board({ outline: rectOutline(12, 10) }),
    netNames: { gnd: "GND", sig: "SIG" },
    traces: [wall("above", 1), wall("below", -1)],
    zones: [
      boardZoneRow("F.Cu", "gnd", {
        clearanceMm: CLEARANCE_MM,
        minWidthMm: MIN_WIDTH_MM,
        islandRemoval: "never",
      }),
    ],
  });
}

/** The pads, tracks and vias that a zone may join, each as one ring. */
function itemsOfNet(pcb: DesignerPcbProjection, { layer, netId }: Pick<PcbZone, "layer" | "netId">) {
  const records = buildCopperRecords({
    layerCount: pcb.board.layerCount,
    placements: pcb.placements,
    padNetIds: new Map(Object.entries(pcb.padNets ?? {})),
    freePads: pcb.freePads,
    traces: pcb.traces,
    vias: pcb.vias,
  });
  const mine = <T extends { netId: string | null }>(items: readonly T[]) =>
    items.filter((item) => item.netId === netId);
  const ringOf = (ring: Array<[number, number]> | null) =>
    ring ? [[...ensureCcwRing(ring.map(([x, y]) => ({ x, y })))]] : [];
  return [
    ...mine(records.pads)
      .filter((pad) => pad.resolvedLayers.includes(layer))
      .map((pad) => [...ensureCcwRing(pad.ring)]),
    ...mine(records.vias).flatMap((via) =>
      ringOf(buildDiscRing(via.center, via.radiusMm)),
    ),
    ...mine(records.traces)
      .filter((track) => track.layer === layer)
      .flatMap(({ pointsMm, halfWidthMm }) =>
        pointsMm
          .slice(1)
          .flatMap((end, i) =>
            ringOf(buildTraceSegmentStadium(pointsMm[i]!, end, halfWidthMm)),
          ),
      ),
  ];
}

describe("minimum width of a zone fill", () => {
  test("a waist narrower than the minimum is no copper at all", () => {
    for (const waistMm of [0.1, 0.25, 0.28]) {
      const [pour] = poursOf(hourglass(waistMm));
      expect(pour!.result.islands).toHaveLength(2);
    }
  });

  test("where a short waist was cut, the parts stay the minimum width apart", () => {
    const [pour] = poursOf(hourglass(0.28));
    const [left, right] = pour!.result.islands.map(({ rings }) =>
      rings[0]!.map(({ x }) => x),
    );
    expect(Math.min(...right!) - Math.max(...left!)).toBeGreaterThan(
      MIN_WIDTH_MM - 0.01,
    );
  });

  test("a waist as wide as the minimum stays", () => {
    const [pour] = poursOf(hourglass(MIN_WIDTH_MM + 0.001));
    expect(pour!.result.islands).toHaveLength(1);
  });

  test("a pad whose copper ring is as narrow as the minimum keeps its spokes", () => {
    // Where the spokes end on the pad, the fill is the ring around the hole:
    // 0.3 mm on this pin of a header. The pad joins what the fill does not.
    const pin = freePad("p", {
      netId: "gnd",
      padType: "std",
      shape: "circle",
      widthMm: 1.6,
      heightMm: 1.6,
      drillMm: 1,
    });
    for (const minWidthMm of [0.25, 0.3, 0.35]) {
      const pcb = projection({
        board: board({ outline: rectOutline(12, 10) }),
        netNames: { gnd: "GND" },
        freePads: [pin],
        zones: [boardZoneRow("F.Cu", "gnd", { padConnection: "thermal", minWidthMm })],
      });
      const [pour] = poursOf(pcb);
      expect(pour!.result.islands.map((island) => island.thermalSpokes)).toEqual([
        [{ padKey: "freepad:p", count: 4 }],
      ]);
    }
  });

  test("random boards: every island holds together at its own minimum width", () => {
    let islands = 0;
    for (let seed = 1; seed <= 6; seed += 1) {
      const first = zonedBoard(seed, { parts: 12, widthMm: 34, heightMm: 26 });
      for (const pcb of [first, edited(first, seeded(seed))]) {
        for (const { zone, result } of poursOf(pcb)) {
          const widthMm = Math.max(
            pcb.board.designRules.minimums.traceWidthMm,
            zone.minWidthMm ?? 0,
          );
          // What the coarse arcs of the fill may take from a neck.
          const radiusMm = widthMm / 2 - 0.005;
          const items = itemsOfNet(pcb, zone);
          for (const { rings } of result.islands) {
            islands += 1;
            const joined = items.filter(
              (item) => intersection([item], rings).length > 0,
            );
            const core = erodeWithTolerance(
              union(rings, joined),
              radiusMm,
              SHAPE_ARC_TOLERANCE_MM,
            );
            expect(groupComponents(core)).toHaveLength(1);
          }
        }
      }
    }
    expect(islands).toBeGreaterThan(100);
  });
});
