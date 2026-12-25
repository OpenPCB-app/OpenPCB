import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DesignerPcbProjection, DesignerSDK } from "../../../sdks";
import { MODULE_SDK_TOKENS } from "../../../sdks";
import { runDrc } from "../../../shared/drc/drc-engine";
import type { AutorouteResult } from "../../../shared/pcb-routing/autoroute";
import { resetSharedSqliteForTesting } from "../db/sqlite-client";
import { ModuleRuntime } from "../modules/module-loader";
import { ModuleRouterRegistry } from "../router/module-registry";
import {
  applied,
  benchBoard,
  planeBoard,
  randomBoard,
  route,
} from "./helpers/autoroute-fixtures";
import { boardZoneRow } from "./helpers/pcb-zone-fixtures";

// The large boards take minutes and guard speed and completion; what guards
// correctness always runs (contract 16 §7).
const isFull = process.env.OPENPCB_AUTOROUTE_BENCH === "full";
const large = isFull ? test : test.skip;

// Far above what a run needs: a slow machine must not change the result.
const timeLimitMs = 600_000;
const TIMEOUT_MS = 300_000;

const routed = (result: AutorouteResult): number =>
  result.connections.filter((c) => c.status === "routed").length;

function openConnections(before: DesignerPcbProjection): number {
  return runDrc(before).violations.filter((v) => v.code === "UNCONNECTED_NET")
    .length;
}

describe("benchmark board: 50 parts, 232 pads, two layers", () => {
  large.each([7, 11])(
    "seed %i: all 90 signal connections",
    (seed) => {
      const result = route(benchBoard(seed), {
        connections: { kind: "all" },
        excludeNetIds: ["GND"],
        timeLimitMs,
      });
      expect(result.connections).toHaveLength(90);
      expect(routed(result)).toBe(90);
      // Work, not seconds: the machine that runs this may be busy.
      expect(result.statistics.expansions).toBeLessThan(20_000_000);
      expect(result.statistics.gridNodes).toBeLessThan(2_000_000);
    },
    TIMEOUT_MS,
  );

  large(
    "with a ground plane, at least 97 % of 148 connections",
    () => {
      const before = benchBoard(7);
      before.zones = [boardZoneRow("B.Cu", "GND")];
      const result = route(before, {
        connections: { kind: "all" },
        timeLimitMs,
      });
      expect(result.connections).toHaveLength(148);
      expect(routed(result)).toBeGreaterThanOrEqual(144);
      expect(openConnections(applied(before, result)) === 0).toBe(
        result.status === "complete",
      );
    },
    TIMEOUT_MS,
  );

  test("one connection of the full board is a small search", () => {
    const result = route(benchBoard(7), {
      connections: { kind: "nets", netIds: ["n1"] },
    });
    expect(result.status).toBe("complete");
    expect(result.statistics.expansions).toBeLessThan(300_000);
  });
});

describe("0.5 mm pitch: a QFP-48 and 24 parts on both sides, 50 x 40 mm", () => {
  large.each([
    [11, 78],
    [13, 81],
  ])(
    "seed %i: all %i connections",
    (seed, connections) => {
      const before = randomBoard(seed, {
        parts: 25,
        widthMm: 50,
        heightMm: 40,
        qfps: 1,
        backShare: 0.3,
      });
      const result = route(before, {
        connections: { kind: "all" },
        timeLimitMs,
      });
      expect(result.connections).toHaveLength(connections);
      expect(routed(result)).toBeGreaterThanOrEqual(connections - 1);
      expect(result.statistics.expansions).toBeLessThan(50_000_000);
    },
    TIMEOUT_MS,
  );
});

// Both sides carry a GND zone, so every new track parts one of them. `route`
// fails on any error the board did not have, a neck in a zone included.
describe("ground on both sides, 14 parts, 30 x 26 mm", () => {
  test.each(isFull ? [13, 15, 25, 27, 29] : [15, 25])(
    "seed %i: complete, and no pin is cut off",
    (seed) => {
      const before = randomBoard(seed, {
        parts: 14,
        widthMm: 30,
        heightMm: 26,
        qfps: 0,
        backShare: 0.3,
      });
      before.zones = [boardZoneRow("B.Cu", "GND"), boardZoneRow("F.Cu", "GND")];
      const result = route(before, {
        connections: { kind: "all" },
        timeLimitMs,
      });
      expect(result.status).toBe("complete");
      expect(openConnections(applied(before, result))).toBe(0);
    },
    TIMEOUT_MS,
  );
});

// Every fifth net is wider than the way out of the QFP's pins.
describe("four layers with a ground and a supply plane, 0.5 mm QFP-48", () => {
  test.each(isFull ? [11, 13] : [13])(
    "seed %i: complete, with necks and with both planes whole",
    (seed) => {
      const before = planeBoard(seed, 0.5);
      const result = route(before, {
        connections: { kind: "all" },
        timeLimitMs,
      });
      expect(result.status).toBe("complete");
      expect(result.necks.length).toBeGreaterThan(0);
      expect(result.connections.filter((c) => c.crossedPlanes)).toEqual([]);
      const after = applied(before, result);
      expect(openConnections(after)).toBe(0);
      const codes = runDrc(after).violations.map((v) => v.code);
      expect(codes).not.toContain("NETCLASS_TRACE_WIDTH");
    },
    TIMEOUT_MS,
  );
});

test(
  "a pin that only the zone joined stays joined, also on a board that is not completed",
  () => {
    const before = randomBoard(21, {
      parts: 14,
      widthMm: 34,
      heightMm: 28,
      qfps: 1,
      backShare: 0.2,
    });
    before.zones = [boardZoneRow("B.Cu", "GND")];
    // Too wide for the pins of the QFP, so these nets stay open.
    before.board.netClasses.push({
      ...before.board.netClasses[0]!,
      id: "wide",
      traceWidthMm: 0.3,
      clearanceMm: 0.4,
      viaDiameterMm: 0.8,
      viaDrillMm: 0.4,
    });
    before.board.perNetClassAssignments = {
      N1: "wide",
      N2: "wide",
      N3: "wide",
    };
    const result = route(before, { connections: { kind: "all" }, timeLimitMs });
    const open = result.connections.filter((c) => c.status === "unrouted");
    expect(open.map((c) => c.netId).sort()).toEqual(["N1", "N2", "N3"]);
    expect(openConnections(applied(before, result))).toBe(3);
  },
  TIMEOUT_MS,
);

test(
  "USB to UART: an imported KiCad board, routed again from bare",
  async () => {
    resetSharedSqliteForTesting();
    process.env.OPENPCB_DB_PATH = path.join(
      os.tmpdir(),
      `autoroute-real-${crypto.randomUUID()}.sqlite`,
    );
    const moduleRegistry = new ModuleRouterRegistry();
    const runtime = new ModuleRuntime({
      moduleRegistry,
      workspaceRoot: path.resolve(import.meta.dir, "../../.."),
    });
    await runtime.bootstrap();
    const sdk = runtime
      .getSdkRegistry()
      .resolve<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
    const archiveFileName = "KiCad_Example_Project_USBtoUART.zip";
    const { designId } = await sdk.commitKicadProject({
      archiveFileName,
      archiveBytes: new Uint8Array(
        await readFile(
          path.resolve(import.meta.dir, "../../../../data", archiveFileName),
        ),
      ),
    });
    const drawn = (await sdk.getPcbProjection(designId))!;
    const bare = { ...drawn, traces: [], vias: [] };
    expect(openConnections(bare)).toBeGreaterThan(0);
    const result = route(bare, { connections: { kind: "all" }, timeLimitMs });
    expect(result.status).toBe("complete");
    expect(openConnections(applied(bare, result))).toBe(0);
  },
  TIMEOUT_MS,
);
