import { describe, expect, test } from "bun:test";
import { netClassForNet } from "../../../shared/pcb-areas/net-class-resolver";
import { computeRatsnest } from "../../../modules/designer/backend/pcb/ratsnest";
import { hitTraceOnLayers } from "../../../modules/designer/frontend/pcb/pcb-hit";
import {
  adoptSessionNet,
  routeStartEvent,
} from "../../../modules/designer/frontend/pcb/tools/route-session-net";
import {
  initialRouteToolState,
  routeToolReducer,
  type RouteSession,
  type RouteToolEvent,
} from "../../../modules/designer/frontend/pcb/tools/route-tool-state";
import type { PcbTrace } from "../../../sdks/designer";
import { board, pad, placement, trace } from "./helpers/drc-fixtures";

const NET_NAMES = { gnd: "GND", vin: "VIN", sig: "SIG" };
const at = (x: number, y: number) => ({ x: x * 1_000_000, y: y * 1_000_000 });

function run(...events: RouteToolEvent[]): RouteSession {
  const state = events.reduce(routeToolReducer, initialRouteToolState);
  if (state.kind !== "routing") throw new Error("expected routing");
  return state.session;
}

function start(netId: string | null, settings = board()): RouteToolEvent {
  return routeStartEvent({
    anchorNm: at(0, 0),
    layer: "F.Cu",
    netId,
    board: settings,
    netNames: NET_NAMES,
  })!;
}

describe("route class follows the net, by the rule DRC uses", () => {
  test("GND and VIN start at their class width without an assignment", () => {
    expect(run(start("gnd"))).toMatchObject({
      netId: "gnd",
      netClassId: "gnd",
      widthMm: 0.4,
      widthSource: "netclass",
    });
    expect(run(start("vin"))).toMatchObject({ netClassId: "power", widthMm: 0.5 });
    expect(run(start("sig"))).toMatchObject({ netClassId: "default", widthMm: 0.25 });
    expect(run(start(null))).toMatchObject({ netId: null, netClassId: "default" });
  });

  test("an explicit assignment beats the name", () => {
    const assigned = board({ perNetClassAssignments: { gnd: "power" } });
    expect(run(start("gnd", assigned))).toMatchObject({
      netClassId: "power",
      widthMm: 0.5,
    });
    expect(netClassForNet(assigned, NET_NAMES, "sig")?.id).toBe("default");
  });
});

describe("adoptSessionNet", () => {
  const drawn = run(
    start(null),
    {
      kind: "rebase-layer",
      anchorNm: at(5, 0),
      layer: "B.Cu",
      runPointsNm: [at(0, 0), at(5, 0)],
      via: { centerNm: at(5, 0) },
    },
  );

  test("the net it lands on goes to the whole session, with that class's width", () => {
    const adopted = adoptSessionNet(drawn, "gnd", board(), NET_NAMES);
    expect(adopted).toMatchObject({ netId: "gnd", netClassId: "gnd", widthMm: 0.4 });
    expect(adopted.boundaries[0]!.run!.widthMm).toBe(0.4);
  });

  test("a width the user picked is kept", () => {
    const picked = run(start(null), {
      kind: "set-width",
      widthMm: 0.3,
      source: "manual",
    });
    expect(adoptSessionNet(picked, "gnd", board(), NET_NAMES)).toMatchObject({
      netClassId: "gnd",
      widthMm: 0.3,
    });
  });

  test("a session that has a net never changes it", () => {
    const session = run(start("sig"));
    expect(adoptSessionNet(session, "gnd", board(), NET_NAMES)).toBe(session);
    expect(adoptSessionNet(drawn, null, board(), NET_NAMES)).toBe(drawn);
  });
});

describe("a branch from the middle of a trace", () => {
  test("starts on the trace itself, not on the nearest grid point", () => {
    const diagonal = trace("t", "sig", [[0, 0], [10, 10]], { layer: "B.Cu" });
    const hit = hitTraceOnLayers([diagonal], { x: 5.1, y: 5 }, ["F.Cu", "B.Cu"])!;
    expect(hit.trace.layer).toBe("B.Cu");
    expect(hit.closestMm.x).toBeCloseTo(5.05, 9);
    expect(hit.closestMm.y).toBeCloseTo(5.05, 9);
  });

  test("the active layer wins, a hidden layer is never hit", () => {
    const top = trace("top", "sig", [[0, 0], [10, 0]]);
    const bottom = trace("bottom", "gnd", [[0, 0], [10, 0]], { layer: "B.Cu" });
    const cursor = { x: 5, y: 0 };
    expect(hitTraceOnLayers([top, bottom], cursor, ["B.Cu", "F.Cu"])!.trace.id).toBe("bottom");
    expect(hitTraceOnLayers([bottom], cursor, ["F.Cu"])).toBeNull();
  });

  test("closes the airwire of the pad it runs to", () => {
    const placements = [[-10, 0], [10, 0], [5, 8]].map(([x, y], i) =>
      placement(`P${i}`, {
        positionMm: { x: x!, y: y! },
        pads: [pad("1", { x: 0, y: 0 }, 1, 1)],
      }),
    );
    const airwires = (traces: PcbTrace[]) =>
      computeRatsnest({
        layerCount: 2,
        placements,
        padNetIds: new Map(placements.map((p) => [`${p.id}|1`, "sig"])),
        freePads: [],
        traces,
        vias: [],
        netNames: new Map(Object.entries(NET_NAMES)),
        netClasses: board().netClasses,
      }).length;
    const trunk = trace("trunk", "sig", [[-10, 0], [10, 0]]);
    expect(airwires([trunk])).toBe(1);

    const hit = hitTraceOnLayers([trunk], { x: 5, y: 0.05 }, ["F.Cu"])!;
    const branch = trace("branch", hit.trace.netId, [
      [hit.closestMm.x, hit.closestMm.y],
      [5, 8],
    ]);
    expect(airwires([trunk, branch])).toBe(0);
    // Without the net of the trunk the same copper closes nothing.
    expect(airwires([trunk, { ...branch, netId: null }])).toBe(1);
  });
});
