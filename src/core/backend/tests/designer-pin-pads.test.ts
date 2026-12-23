/**
 * Schematic pins to footprint pads, from the pin map to the board: every pad a
 * pin owns carries its net, a pad never carries two, and a pin without a pad is
 * reported instead of dropped.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import type {
  DesignerCommand,
  DesignerDerivedNet,
  DesignerPcbProjection,
  DesignerSchematicProjection,
  DesignerSDK,
  LibraryPinMapEntry,
} from "../../../sdks";
import { correlateNetPads } from "../../../modules/designer/backend/pcb/net-pad-correlation";
import { runDrc } from "../../../shared/drc/drc-engine";
import { pinPadResolver } from "../../../shared/pcb-connectivity/pin-pads";
import { getSharedSqlite } from "../db/sqlite-client";
import {
  bootDesignerRuntime,
  dispatchOk,
  envelope,
} from "./helpers/designer-runtime";
import { pad, placement } from "./helpers/drc-fixtures";

const map = (...entries: Array<[string, string]>): LibraryPinMapEntry[] =>
  entries.map(([pinNumber, padNumber]) => ({ pinNumber, padNumber }) as LibraryPinMapEntry);

describe("pinPadResolver", () => {
  test("no map: the pad with the same number", () => {
    expect(pinPadResolver(null)("7")).toEqual(["7"]);
    expect(pinPadResolver(undefined)(" A1 ")).toEqual(["A1"]);
    expect(pinPadResolver([])("7")).toEqual(["7"]);
  });

  test("one pin can own several pads", () => {
    const padsFor = pinPadResolver(map(["1", "1"], ["2", "2"], ["3", "3"], ["2", "4"]));
    expect(padsFor("2")).toEqual(["2", "4"]);
    expect(padsFor("1")).toEqual(["1"]);
  });

  test("a swapped map is followed, and its pads are not taken back by number", () => {
    const swapped = pinPadResolver(map(["1", "2"], ["2", "1"]));
    expect(swapped("1")).toEqual(["2"]);
    expect(swapped("2")).toEqual(["1"]);
    expect(pinPadResolver(map(["1", "2"]))("2")).toEqual([]);
  });

  test("a pin a partial map leaves out falls back to its own number", () => {
    expect(pinPadResolver(map(["1", "1"], ["2", "2"]))("3")).toEqual(["3"]);
  });

  test("numbers are compared trimmed, and an empty pin has no pad", () => {
    expect(pinPadResolver(map([" 1", "1 "]))("1 ")).toEqual(["1"]);
    expect(pinPadResolver(null)("  ")).toEqual([]);
  });
});

/** One part `U1` whose pins `p<i>` carry `numbers[i]`, and the nets over them. */
function correlate(input: {
  numbers: Array<string | null>;
  pads: string[];
  pinMap?: LibraryPinMapEntry[];
  nets: Array<{ id: string; pins: number[]; wired?: boolean }>;
}) {
  const schematic = {
    parts: [
      { id: "U1", pins: input.numbers.map((number, i) => ({ id: `p${i}`, number })) },
    ],
    nets: input.nets.map(
      (net): DesignerDerivedNet => ({
        id: net.id,
        name: net.id.toUpperCase(),
        pinIds: net.pins.map((i) => `p${i}`),
        wireIds: net.wired === false ? [] : [`w-${net.id}`],
        labelIds: [],
        primitiveIds: [],
      }),
    ),
  } as unknown as DesignerSchematicProjection;
  const u1 = placement("U1", {
    pads: input.pads.map((number, i) => pad(number, { x: i * 2, y: 0 }, 1, 1)),
  });
  if (input.pinMap) u1.footprint.pinMap = input.pinMap;
  return correlateNetPads(schematic, [u1]);
}

describe("correlateNetPads", () => {
  test("a pin mapped to two pads puts its net on both", () => {
    const { padNets, netPads, unmatchedNetPins } = correlate({
      numbers: ["1", "2"],
      pads: ["1", "2", "4"],
      pinMap: map(["1", "1"], ["2", "2"], ["2", "4"]),
      nets: [{ id: "gnd", pins: [0] }, { id: "vout", pins: [1] }],
    });
    expect(padNets).toEqual({ "U1|1": "gnd", "U1|2": "vout", "U1|4": "vout" });
    expect(netPads.get("vout")!.map((p) => p.padNumber)).toEqual(["2", "4"]);
    expect(unmatchedNetPins).toEqual([]);
  });

  test("two nets on one pad: the first keeps it, the other is reported", () => {
    const { padNets, unmatchedNetPins, warnings } = correlate({
      numbers: ["1", "1"],
      pads: ["1"],
      nets: [{ id: "a", pins: [0] }, { id: "b", pins: [1] }],
    });
    expect(padNets).toEqual({ "U1|1": "a" });
    expect(unmatchedNetPins).toEqual([
      { netId: "b", placementId: "U1", pinNumber: "1", reason: "pad-shared" },
    ]);
    expect(warnings.some((w) => w.includes("different nets"))).toBe(true);
  });

  test("an untouched pin's own net never takes the pad of a wired one", () => {
    const { padNets, unmatchedNetPins } = correlate({
      numbers: ["1", "1"],
      pads: ["1"],
      nets: [{ id: "lone", pins: [0], wired: false }, { id: "wired", pins: [1] }],
    });
    expect(padNets).toEqual({ "U1|1": "wired" });
    expect(unmatchedNetPins).toEqual([]);
  });

  test("a wired pin without a pad or a number is reported; an untouched one is not", () => {
    const { unmatchedNetPins } = correlate({
      numbers: ["1", "9", null, "8"],
      pads: ["1"],
      nets: [
        { id: "a", pins: [0, 1, 2] },
        { id: "lone", pins: [3], wired: false },
      ],
    });
    expect(unmatchedNetPins).toEqual([
      { netId: "a", placementId: "U1", pinNumber: "9", reason: "no-pad" },
      { netId: "a", placementId: "U1", pinNumber: null, reason: "no-number" },
    ]);
  });

  test("a part with no pads at all is one warning, not one row per pin", () => {
    const { unmatchedNetPins, warnings } = correlate({
      numbers: ["1", "2"],
      pads: [],
      nets: [{ id: "a", pins: [0] }, { id: "b", pins: [1] }],
    });
    expect(unmatchedNetPins).toEqual([]);
    expect(warnings).toHaveLength(1);
  });
});

// ── on a real board ───────────────────────────────────────────────────────

const PACK = path.resolve(
  import.meta.dir,
  "../../../../resources/core-library/openpcb-core-library-0.1.0-beta.1.opclib",
);

describe("AMS1117 in SOT-223: output pin 2 owns the lead and the tab", () => {
  let sdk: DesignerSDK;
  const previousPack = process.env.OPENPCB_BUNDLED_LIBRARY_PATH;

  beforeAll(async () => {
    process.env.OPENPCB_BUNDLED_LIBRARY_PATH = PACK;
    ({ sdk } = await bootDesignerRuntime("pin-pads"));
  });
  afterAll(() => {
    if (previousPack === undefined) delete process.env.OPENPCB_BUNDLED_LIBRARY_PATH;
    else process.env.OPENPCB_BUNDLED_LIBRARY_PATH = previousPack;
  });

  const ok = (designId: string, command: DesignerCommand) => dispatchOk(sdk, designId, command);
  const board = async (designId: string): Promise<DesignerPcbProjection> =>
    (await sdk.getPcbProjection(designId))!;

  async function regulatorBoard() {
    const { id: designId } = await sdk.createDesign();
    const partId = (
      await ok(designId, {
        type: "place_part",
        componentId: "openpcb.core.ic.ams1117-3v3-sot-223",
        positionNm: { x: 0, y: 0 },
      })
    ).createdEntityId!;
    const pins = (await sdk.getSchematicProjection(designId))!.parts[0]!.pins;
    for (const [number, text] of [["1", "GND"], ["2", "+3V3"], ["3", "VIN"]] as const) {
      await ok(designId, {
        type: "upsert_label",
        text,
        positionNm: pins.find((p) => p.number === number)!.worldPositionNm,
        confirmMerge: true,
      } as DesignerCommand);
    }
    const u1 = (await board(designId)).placements.find((p) => p.partId === partId)!;
    await ok(designId, {
      type: "pcb_move_placement",
      placementId: u1.id,
      positionMm: { x: 0, y: 0 },
    });
    const netIds = Object.fromEntries(
      Object.entries((await board(designId)).netNames).map(([id, name]) => [name, id]),
    );
    const at = (number: string) =>
      u1.footprint.preview!.pads.find((p) => p.number === number)!.centerMm;
    return { designId, partId, u1, netIds, at };
  }

  /** A trace from pad `from` around the package to the tab. */
  const toTab = (at: (n: string) => { x: number; y: number }, from: string, netId: string) => {
    const nm = (mm: number) => Math.round(mm * 1e6);
    const start = at(from);
    const tab = at("4");
    const y = start.y < 0 ? -6 : 6;
    return {
      type: "pcb_add_trace",
      layer: "F.Cu",
      pointsNm: [start, { x: start.x, y }, { x: tab.x, y }, tab].map((p) => ({
        x: nm(p.x),
        y: nm(p.y),
      })),
      widthMm: 0.5,
      netId,
      netClassId: "default",
      segmentMode: "manhattan-90",
    } as DesignerCommand;
  };

  test("the tab carries the output net and is open until it is routed", async () => {
    const { designId, u1, netIds } = await regulatorBoard();
    const p = await board(designId);
    expect(p.padNets![`${u1.id}|1`]).toBe(netIds.GND!);
    expect(p.padNets![`${u1.id}|2`]).toBe(netIds["+3V3"]!);
    expect(p.padNets![`${u1.id}|3`]).toBe(netIds.VIN!);
    expect(p.padNets![`${u1.id}|4`]).toBe(netIds["+3V3"]!);
    expect(p.ratsnest.map((s) => s.netId)).toEqual([netIds["+3V3"]!]);
    expect(runDrc(p).countsByCode.UNCONNECTED_NET).toBe(1);
  });

  test("ground copper on the tab is a short circuit, live and in the report", async () => {
    const { designId, netIds, at } = await regulatorBoard();
    const command = toTab(at, "1", netIds.GND!);
    const head = await sdk.getSchematicProjection(designId);
    const live = await sdk.dispatchCommand(designId, envelope(designId, head!.revision, command));
    expect(live.ok).toBe(false);
    expect(JSON.stringify(live)).toContain("NET_SHORT_CIRCUIT");

    const p = await board(designId);
    const report = runDrc({
      ...p,
      traces: [
        { ...(command as unknown as (typeof p.traces)[number]), id: "gnd_tab" },
      ],
    });
    expect(report.countsByCode.NET_SHORT_CIRCUIT).toBe(1);
  });

  test.each([
    ["the tab", "4"],
    ["the lead", "2"],
  ])("a refresh is refused when the new footprint lost only %s", async (_name, lostPad) => {
    const { designId, partId } = await regulatorBoard();
    const db = getSharedSqlite();
    const { footprint_id: footprintId } = db
      .query("SELECT footprint_id FROM library_components WHERE id = ?")
      .get("openpcb.core.ic.ams1117-3v3-sot-223") as { footprint_id: string };
    const row = db
      .query("SELECT * FROM library_footprints WHERE id = ?")
      .get(footprintId) as Record<string, unknown>;
    const column = Object.keys(row).find(
      (key) => typeof row[key] === "string" && (row[key] as string).includes('"pads"'),
    )!;
    const original = row[column] as string;
    const withoutPad = JSON.parse(original);
    const strip = (value: unknown): void => {
      if (value === null || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        if (key === "pads" && Array.isArray(child)) {
          (value as Record<string, unknown>)[key] = child.filter((p) => p.number !== lostPad);
        } else strip(child);
      }
    };
    strip(withoutPad);
    db.query(`UPDATE library_footprints SET ${column} = ? WHERE id = ?`).run(
      JSON.stringify(withoutPad),
      footprintId,
    );
    const head = await sdk.getSchematicProjection(designId);
    const result = await sdk.dispatchCommand(
      designId,
      envelope(designId, head!.revision, { type: "refresh_part_footprint", partIds: [partId] }),
    );
    db.query(`UPDATE library_footprints SET ${column} = ? WHERE id = ?`).run(original, footprintId);
    expect(result).toMatchObject({
      ok: false,
      code: "FOOTPRINT_PIN_MISMATCH",
      missingPinNumbers: ["2"],
    });
  });

  test("a stored pin map that lost a pin: the wired pin is a DRC error", async () => {
    const { designId, u1 } = await regulatorBoard();
    // Point pin 3 at a pad the footprint does not have, as a wrong library
    // entry would.
    const db = getSharedSqlite();
    const parts = db
      .query("SELECT * FROM designer_schematic_parts WHERE design_id = ?")
      .all(designId) as Array<Record<string, unknown>>;
    const column = Object.keys(parts[0]!).find(
      (key) => typeof parts[0]![key] === "string" && (parts[0]![key] as string).includes("pinMap"),
    )!;
    const part = JSON.parse(parts[0]![column] as string);
    const setPin3 = (value: unknown): void => {
      if (value === null || typeof value !== "object") return;
      const entry = value as Record<string, unknown>;
      if (entry.pinNumber === "3" && "padNumber" in entry) entry.padNumber = "33";
      for (const child of Object.values(value)) setPin3(child);
    };
    setPin3(part);
    db.query(`UPDATE designer_schematic_parts SET ${column} = ? WHERE design_id = ?`).run(
      JSON.stringify(part),
      designId,
    );
    const p = await board(designId);
    expect(p.unmatchedNetPins).toEqual([
      { netId: expect.any(String), placementId: u1.id, pinNumber: "3", reason: "no-pad" },
    ]);
    const rows = runDrc(p).violations.filter((v) => v.code === "NET_PIN_WITHOUT_PAD");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.severity).toBe("error");
    expect(rows[0]!.message).toContain("VIN");
  });
});
