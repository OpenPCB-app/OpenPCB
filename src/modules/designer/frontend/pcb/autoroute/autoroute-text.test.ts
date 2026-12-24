import { describe, expect, it, vi } from "vitest";
import type { DesignerPcbProjection } from "../../../../../sdks";
import type { RouteFailure } from "../../../backend/routing/route-proposal";
import { emptyPcbSelection } from "../pcb-selection";
import { autorouteMenuGroup } from "./autoroute-menu";
import { autorouteScope, netsOfSelection } from "./autoroute-scope";
import {
  failureRows,
  nothingOpenText,
  relaidText,
  resultText,
  scopeText,
  waitingText,
} from "./autoroute-text";

const at = (x: number) => ({ x, y: 0 });
const airwire = (netId: string, from: string, to: string, toX = 5) => ({
  netId,
  netClassId: "default",
  fromMm: at(-5),
  toMm: at(toX),
  from: { kind: "pad", placementId: from, padNumber: "1" },
  to: { kind: "pad", placementId: to, padNumber: "1" },
});

/** 40 mm wide; R9 lies at x = 50, beside it. */
const board = {
  designId: "a",
  revision: 1,
  netNames: { gnd: "GND", vin: "VIN", sig: "SIG" },
  padNets: {
    "r1|1": "gnd",
    "r1|2": "vin",
    "r2|1": "gnd",
    "r2|2": "sig",
    "r9|1": "vin",
  },
  placements: ["r1", "r2", "r9"].map((id) => ({
    id,
    reference: id.toUpperCase(),
  })),
  traces: [{ id: "t1", netId: "sig" }],
  vias: [{ id: "v1", netId: null }],
  freePads: [],
  zones: [{ id: "z1", netId: "gnd" }],
  ratsnest: [airwire("gnd", "r1", "r2"), airwire("vin", "r1", "r9", 50)],
  board: {
    outline: { kind: "rect", widthMm: 40, heightMm: 40, centerMm: at(0) },
    cutouts: [],
  },
} as unknown as DesignerPcbProjection;
const routed = { ...board, ratsnest: [] };

const select = (picked: Partial<ReturnType<typeof emptyPcbSelection>>) => ({
  ...emptyPcbSelection(),
  ...picked,
});

describe("what will be routed", () => {
  it("is the whole board, or the open nets of the selection", () => {
    expect(scopeText(autorouteScope(board, null))).toBe(
      "All 2 open connections",
    );
    const part = netsOfSelection(
      board,
      select({ placementIds: new Set(["r1"]) }),
    );
    expect(scopeText(autorouteScope(board, part))).toBe(
      "2 nets of the selection: 2 open connections",
    );
    const mixed = netsOfSelection(
      board,
      select({
        traceIds: new Set(["t1"]),
        viaIds: new Set(["v1"]),
        zoneIds: new Set(["z1"]),
      }),
    );
    expect(mixed).toEqual(new Set(["sig", "gnd"]));
    expect(autorouteScope(board, mixed)).toMatchObject({ netIds: ["gnd"] });
    expect(scopeText(autorouteScope(board, mixed))).toBe(
      "Net GND: 1 open connection",
    );
  });

  it("says why there is nothing to route", () => {
    const text = (
      projection: DesignerPcbProjection,
      nets: Set<string> | null,
    ) => {
      const scope = autorouteScope(projection, nets);
      expect(scopeText(scope)).toBeNull();
      return nothingOpenText(scope);
    };
    expect(text(routed, null)).toBe(
      "Every connection on this board is routed.",
    );
    expect(text(board, new Set(["sig"]))).toMatch(
      /^Everything in the selection is routed/,
    );
    expect(text({ ...routed, padNets: { "r1|1": "gnd" } }, null)).toMatch(
      /^There is nothing to connect yet/,
    );
  });

  it("names the parts that still lie beside the board", () => {
    expect(waitingText(autorouteScope(board, new Set(["gnd"])))).toBeNull();
    expect(waitingText(autorouteScope(board, null))).toBe(
      "R9 still lies beside the board. Place it first, or 1 connection will stay open.",
    );
    expect(waitingText(autorouteScope(board, new Set(["vin"])))).toBe(
      "R9 still lies beside the board. Place it on the board first.",
    );
  });
});

const failure = (overrides: Partial<RouteFailure>): RouteFailure => ({
  netId: "vin",
  netName: "VIN",
  from: "R1.2",
  to: "R9.1",
  reason: "no-path",
  partsToPlace: [],
  stuckAt: { x: 1, y: 2, layer: "F.Cu" },
  blockedBy: [],
  enclosedPad: null,
  exit: null,
  ...overrides,
});
const blocker = (
  kind: "trace" | "keepout" | "zone",
  netName: string | null,
) => ({
  kind,
  netName,
  pad: null,
  at: { x: 1, y: 2, layer: "F.Cu" as const },
});

describe("what came of it", () => {
  it("counts connections", () => {
    expect(resultText(21, 23)).toBe("21 of 23 connections routed");
    expect(resultText(23, 23)).toBe("All 23 connections routed");
    expect(resultText(1, 1)).toBe("The connection is routed");
    expect(relaidText([])).toBeNull();
    expect(relaidText(["A", "B", "C", "D", "E"])).toBe(
      "Existing tracks of A, B, C and 2 more were laid anew.",
    );
  });

  it("offers the checkbox only while it is off and a track is in the way", () => {
    const text = (kind: "trace" | "keepout", mayRemove: boolean) =>
      failureRows(
        [failure({ blockedBy: [blocker(kind, "SIG")] })],
        mayRemove,
      )[0]!;
    expect(text("trace", false)).toMatchObject({
      title: "R1.2 to R9.1 (VIN)",
      text: "A track of SIG closes the way. Let existing tracks be laid anew, or make room.",
      netId: "vin",
      place: { x: 1, y: 2 },
    });
    expect(text("trace", true).text).not.toContain("anew");
    expect(text("keepout", false).text).toBe(
      "A keepout closes the way. Make room there, or add copper layers.",
    );
  });

  it("gives every reason a sentence that names what to do", () => {
    const reasons = [
      "pad-enclosed",
      "no-path",
      "congested",
      "layer-not-allowed",
      "refused-by-drc",
      "plane-cut",
      "not-connected",
    ] as const;
    const texts = reasons.map(
      (reason) =>
        failureRows(
          [failure({ reason, blockedBy: [blocker("zone", "GND")] })],
          false,
        )[0]!.text,
    );
    expect(new Set(texts).size).toBe(reasons.length);
    for (const text of texts) expect(text).toMatch(/^[A-Z].*\. [A-Z].*\.$/);
  });

  it("says what the way out of a pad has room for", () => {
    const text = (widestMm: number, kind: "trace" | "keepout" = "keepout") =>
      failureRows(
        [
          failure({
            reason: "pad-enclosed",
            enclosedPad: "R1.2",
            blockedBy: [blocker(kind, "SIG")],
            exit: { widthMm: 0.5, widestMm },
          }),
        ],
        false,
      )[0]!.text;
    expect(text(0)).toBe(
      "No track gets out of R1.2: a keepout is too close. Make room around it.",
    );
    expect(text(0.2)).toMatch(
      /^R1\.2 has room for a 0\.2 mm track, but this net needs 0\.5 mm\./,
    );
    expect(text(0.2, "trace")).toMatch(
      /Let existing tracks be laid anew, or make room\.$/,
    );
    expect(text(0.5)).toMatch(/Draw this track by hand\.$/);
  });

  it("has one row for the parts beside the board and one for the time limit", () => {
    const waiting = {
      reason: "part-not-on-board" as const,
      partsToPlace: ["R9"],
    };
    const rows = failureRows(
      [
        failure({ ...waiting, partsToPlace: ["R10", "R9"] }),
        failure({ ...waiting, from: "R2.2" }),
        failure({ reason: "time-limit" }),
        failure({ reason: "time-limit", from: "R3.1" }),
      ],
      false,
    );
    expect(rows.map(({ title, text }) => [title, text])).toEqual([
      [
        "R9 and R10 lie beside the board",
        "2 connections wait for them. Place them on the board, then route again.",
      ],
      ["Time ran out", "2 connections are still open. Route again to go on."],
    ]);
  });
});

describe("the context menu", () => {
  const group = (
    overrides: Partial<Parameters<typeof autorouteMenuGroup>[0]>,
  ) =>
    autorouteMenuGroup({
      projection: board,
      clickedNetId: null,
      selection: emptyPcbSelection(),
      pinnedNetId: null,
      isRunning: false,
      onRoute: () => {},
      ...overrides,
    })?.items.map((item) =>
      item.kind === "action" ? [item.label, item.disabled] : [],
    );

  it("offers the net under the cursor and the nets of the selection", () => {
    const parts = select({ placementIds: new Set(["r1", "r2"]) });
    expect(group({})).toBeUndefined();
    expect(group({ pinnedNetId: "vin" })).toEqual([
      ["Route this net (VIN)", false],
    ]);
    expect(group({ clickedNetId: "gnd", selection: parts })).toEqual([
      ["Route this net (GND)", false],
      ["Route these nets (2)", false],
    ]);
    expect(group({ clickedNetId: "sig" })).toEqual([
      ["Route this net (SIG)", true],
    ]);
    expect(group({ selection: parts, isRunning: true })).toEqual([
      ["Route these nets (2)", true],
    ]);
  });

  it("starts with exactly these nets", () => {
    const onRoute = vi.fn();
    const items = autorouteMenuGroup({
      projection: board,
      clickedNetId: null,
      selection: select({ placementIds: new Set(["r2"]) }),
      pinnedNetId: null,
      isRunning: false,
      onRoute,
    })!.items;
    expect(items).toHaveLength(1);
    if (items[0]!.kind === "action") items[0]!.onSelect();
    expect(onRoute).toHaveBeenCalledWith(new Set(["gnd"]));
  });
});
