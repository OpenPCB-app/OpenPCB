import { describe, expect, test } from "bun:test";
import type {
  DesignerPcbProjection,
  PcbCopperLayerId,
  PcbKeepout,
  PcbPointMm,
  PcbZone,
} from "../../../sdks/designer";
import type { AutorouteRequest } from "../../../shared/pcb-routing/autoroute";
import { ALL, pads, rectOutline, route } from "./helpers/autoroute-fixtures";
import {
  boardWithRules,
  pad,
  placement,
  projection,
  trace,
} from "./helpers/drc-fixtures";
import {
  boardZoneRow,
  keepoutRow,
  polygonZoneRow,
} from "./helpers/pcb-zone-fixtures";

const box = (x0: number, y0: number, x1: number, y1: number): PcbPointMm[] => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

/** A strip across the board, 1 mm wide, that leaves the top `openMm` free. */
const wall = (id: string, layers: PcbCopperLayerId[], openMm = 0): PcbKeepout =>
  keepoutRow(id, layers, box(-0.5, -20, 0.5, 10 - openMm), { vias: false });

/** Net `a` from left to right on 30 x 20 mm and four layers; In1 is ground. */
function fourLayers(
  keepouts: PcbKeepout[],
  parts: Partial<DesignerPcbProjection> = {},
  zones: PcbZone[] = [boardZoneRow("In1.Cu", "GND")],
): DesignerPcbProjection {
  return projection({
    ...pads([
      { id: "A", net: "a", at: [-10, -8] },
      { id: "B", net: "a", at: [10, -8] },
    ]),
    zones,
    keepouts,
    ...parts,
    netNames: { a: "a", w: "w", GND: "GND" },
    board: {
      ...boardWithRules({ layerCount: 4 }),
      outline: rectOutline(30, 20),
    },
  });
}

describe("an inner layer that another net's zone fills", () => {
  const outer: PcbCopperLayerId[] = ["F.Cu", "In2.Cu", "B.Cu"];

  test("is left alone while a way round it exists, however long", () => {
    // 20 mm straight on, but the only gap of the other layers is at the top.
    const result = route(fourLayers([wall("k", outer, 3)]));
    const [record] = result.connections;
    expect(record!.status).toBe("routed");
    expect(record!.lengthMm).toBeGreaterThan(35);
    expect(record!.layers).not.toContain("In1.Cu");
    expect(record!.crossedPlanes).toBeUndefined();
  });

  test("is crossed when nothing else is left, and the result says so", () => {
    const [record] = route(fourLayers([wall("k", outer)])).connections;
    expect(record).toMatchObject({ status: "routed", viaCount: 2 });
    expect(record!.crossedPlanes).toHaveLength(1);
    const [crossed] = record!.crossedPlanes!;
    expect(crossed).toMatchObject({ netId: "GND", layer: "In1.Cu" });
    // Over the 1 mm strip and no further than it must be.
    expect(crossed!.lengthMm).toBeGreaterThan(1);
    expect(crossed!.lengthMm).toBeLessThan(4);
  });

  test("is tried before many joins are pushed in between the others", () => {
    // One layer has a gap, for one track; the plane has room for the other five.
    const names = Array.from({ length: 6 }, (_, i) => `n${i}`);
    const before = fourLayers(
      [wall("k", ["In2.Cu", "B.Cu"]), wall("g", ["F.Cu"], 1.2)],
      pads(
        names.flatMap((net, i) => [
          { id: `A${i}`, net, at: [-10, i * 2 - 8] as [number, number] },
          { id: `B${i}`, net, at: [10, i * 2 - 8] as [number, number] },
        ]),
      ),
    );
    before.netNames = Object.fromEntries(
      [...names, "GND"].map((name) => [name, name]),
    );
    const { status, connections, statistics } = route(before);
    expect(status).toBe("complete");
    expect(connections.filter((c) => c.crossedPlanes)).toHaveLength(5);
    // Pushing them in one by one takes 121 rounds.
    expect(statistics.iterations).toBeLessThan(40);
  });

  test("carries what the outer layers have no room for", () => {
    // Ten nets in another order at each end of a board that is 6 mm high.
    const order = [6, 0, 3, 2, 1, 4, 7, 5, 8, 9];
    const at = (x: number, i: number) => ({
      x: x + (i % 2 ? 1.4 : 0),
      y: (i - 4.5) / 2,
    });
    const part = (id: string, x: number) =>
      placement(id, {
        pads: order.map((_, i) =>
          pad(String(i + 1), at(x, i), 0.6, 0.28, { layer: "F.Cu" }),
        ),
      });
    const before = projection({
      placements: [part("A", -14), part("B", 13)],
      padNets: Object.fromEntries(
        order.flatMap((other, i) => [
          [`A|${i + 1}`, `n${i}`],
          [`B|${other + 1}`, `n${i}`],
        ]),
      ),
      netNames: Object.fromEntries(
        ["GND", ...order.map((i) => `n${i}`)].map((name) => [name, name]),
      ),
      zones: [boardZoneRow("In1.Cu", "GND"), boardZoneRow("In2.Cu", "GND")],
      board: {
        ...boardWithRules({ layerCount: 4 }),
        outline: rectOutline(36, 6),
      },
    });
    const { connections } = route(before);
    // With the planes at the price of a last resort all the time, 8 of 10 fit.
    expect(
      connections.filter((c) => c.status === "routed").length,
    ).toBeGreaterThanOrEqual(9);
  });

  test("is free to use when the request names it", () => {
    const before = fourLayers([wall("k", outer, 3)]);
    const layers: PcbCopperLayerId[] = ["F.Cu", "In1.Cu"];
    const [record] = route(before, { ...ALL, layers }).connections;
    expect(record!.lengthMm).toBeLessThan(25);
    expect(record!.crossedPlanes).toMatchObject([
      { netId: "GND", layer: "In1.Cu" },
    ]);
  });

  test("comes after copper that may be removed", () => {
    // A track of `w` closes the one gap that the keepout leaves.
    const before = fourLayers([wall("k", ["In2.Cu", "B.Cu"])], {
      ...pads([
        { id: "A", net: "a", at: [-10, -8] },
        { id: "B", net: "a", at: [10, -8] },
        { id: "W1", net: "w", at: [0, -9.2] },
        { id: "W2", net: "w", at: [0, 9.2] },
      ]),
      traces: [
        trace(
          "w1",
          "w",
          [
            [0, -9.2],
            [0, 9.2],
          ],
          { widthMm: 0.3, layer: "F.Cu" },
        ),
      ],
    });
    const request = (ripUp?: AutorouteRequest["ripUp"]): AutorouteRequest => ({
      connections: { kind: "nets", netIds: ["a"] },
      ...(ripUp ? { ripUp } : {}),
    });
    const kept = route(before, request());
    expect(kept.removedTraceIds).toEqual([]);
    expect(kept.connections[0]!.crossedPlanes).toBeDefined();
    const freed = route(before, request({ netIds: ["w"] }));
    expect(freed.removedTraceIds).toEqual(["w1"]);
    expect(freed.status).toBe("complete");
    expect(freed.connections.map((c) => c.crossedPlanes)).toEqual([
      undefined,
      undefined,
    ]);
    // Where that does not help, the plane is still the last way.
    const shut = { ...before, keepouts: [wall("k", outer)], traces: [] };
    const last = route(shut, request("all")).connections[0]!;
    expect(last.status).toBe("routed");
    expect(last.crossedPlanes).toBeDefined();
  });

  test("counts only what lies in the zone, and not a zone of its own", () => {
    const strip = polygonZoneRow("z", "In1.Cu", "GND", box(-2, -10, 2, 10));
    const layers: PcbCopperLayerId[] = ["F.Cu", "In1.Cu"];
    const keepouts = [
      keepoutRow("k", ["F.Cu"], box(-6, -20, 6, 20), { vias: false }),
    ];
    const before = fourLayers(keepouts, {}, [strip]);
    const [record] = route(before, { ...ALL, layers }).connections;
    expect(record!.crossedPlanes).toHaveLength(1);
    expect(record!.crossedPlanes![0]!.lengthMm).toBeCloseTo(4, 6);
    const own = fourLayers(keepouts, {}, [{ ...strip, netId: "a" }]);
    const [mine] = route(own, { ...ALL, layers }).connections;
    expect(mine!.status).toBe("routed");
    expect(mine!.crossedPlanes).toBeUndefined();
  });
});
