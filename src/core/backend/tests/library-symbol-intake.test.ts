/** What a symbol needs before it is saved: LIB-06 (derived symbols) and LIB-10 (duplicate pins). */
import { beforeAll, describe, expect, test } from "bun:test";
import { parseKicadSymbolLib } from "@openpcb/kicad-parsers";
import os from "node:os";
import path from "node:path";
import { flattenDerivedSymbols } from "../../../modules/library/backend/import/kicad-derived-symbols";
import { resetSharedSqliteForTesting } from "../db/sqlite-client";
import { DiagnosticsStore } from "../diagnostics/diagnostics-store";
import { createHttpServer } from "../http/create-http-server";
import { ModuleRuntime } from "../modules/module-loader";
import { ModuleRouterRegistry } from "../router/module-registry";

const pin = (type: string, number: string, name: string, y: number) =>
  `(pin ${type} line (at -5.08 ${y} 0) (length 2.54)
     (name "${name}" (effects (font (size 1.27 1.27))))
     (number "${number}" (effects (font (size 1.27 1.27)))))`;

const LIBRARY = `(kicad_symbol_lib (version 20241209) (generator "kicad_symbol_editor")
  (symbol "BSS138" (pin_names (hide yes)) (in_bom yes) (on_board yes)
    (property "Reference" "Q" (at 5.08 1.905 0))
    (property "Value" "BSS138" (at 5.08 0 0))
    (property "Footprint" "Package_TO_SOT_SMD:SOT-23" (at 5.08 -1.905 0))
    (property "Description" "50V Vds, \\"logic\\" level" (at 0 0 0))
    (symbol "BSS138_0_1" (circle (center 1.651 0) (radius 2.794) (stroke (width 0.254)) (fill (type none))))
    (symbol "BSS138_1_1" ${pin("input", "01", "G", 0)} ${pin("passive", "2", "S", -5.08)} ${pin("passive", "3", "D", 5.08)}))
  (symbol "2N7002" (extends "BSS138")
    (property "Reference" "Q" (at 5.08 1.905 0))
    (property "Value" "2N7002" (at 5.08 0 0))
    (property "Footprint" "" (at 5.08 -1.905 0))
    (property "Description" "60V Vds" (at 0 0 0)))
  (symbol "2N7002K" (extends "2N7002") (property "Value" "2N7002K" (at 5.08 0 0)))
  (symbol "LOST" (extends "ELSEWHERE") (property "Value" "LOST" (at 0 0 0)))
  (symbol "LOOP" (extends "LOOP") (property "Value" "LOOP" (at 0 0 0)))
  (symbol "LOGO" (property "Reference" "#LOGO" (at 0 0 0)) (property "Value" "LOGO" (at 0 0 0)))
  (symbol "TWICE" (property "Reference" "U" (at 0 0 0)) (property "Value" "TWICE" (at 0 0 0))
    (symbol "TWICE_1_1" ${pin("power_in", "1", "VIN", 0)} ${pin("power_in", "1", "GND", 5.08)})))`;

let send: (route: string, body: unknown) => Promise<Response>;

beforeAll(async () => {
  resetSharedSqliteForTesting();
  process.env.OPENPCB_DB_PATH = path.join(os.tmpdir(), `symbol-intake-${crypto.randomUUID()}.sqlite`);
  const moduleRegistry = new ModuleRouterRegistry();
  const moduleRuntime = new ModuleRuntime({
    moduleRegistry,
    workspaceRoot: path.resolve(import.meta.dir, "../../.."),
  });
  await moduleRuntime.bootstrap();
  const server = createHttpServer({ diagnosticsStore: new DiagnosticsStore(), moduleRegistry, moduleRuntime });
  send = (route, body) =>
    server.fetch(
      new Request(`http://localhost/api/modules/library/imports/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
});

const symbolLibrary = { fileName: "FET.kicad_sym", content: LIBRARY };

interface Inspected {
  symbols: { id: string; name: string; pinCount: number }[];
  warnings: { itemName: string; code: string }[];
}
const inspect = async () =>
  ((await (await send("kicad/inspect", { symbolLibrary, footprints: [] })).json()) as { data: Inspected }).data;

async function importSymbol(name: string): Promise<{ status: number; detail: string }> {
  const { symbols } = await inspect();
  const response = await send("kicad", {
    symbolLibrary,
    footprints: [],
    selection: { symbolId: symbols.find((s) => s.name === name)!.id, footprintId: null },
    component: { name, description: "" },
  });
  const body = (await response.json()) as { detail?: string };
  return { status: response.status, detail: body.detail ?? "" };
}

describe("flattenDerivedSymbols", () => {
  const flat = parseKicadSymbolLib(flattenDerivedSymbols(LIBRARY).content);
  const symbol = (name: string) => flat.symbols.find((s) => s.name === name)!;

  test("a derived symbol has its parent's pins and its own fields", () => {
    for (const name of ["2N7002", "2N7002K"]) {
      expect(symbol(name).pins.map((p) => [p.number, p.name])).toEqual([["01", "G"], ["2", "S"], ["3", "D"]]);
      expect(symbol(name).properties.Description).toBe("60V Vds");
      // An empty field falls back to the parent's.
      expect(symbol(name).properties.Footprint).toBe("Package_TO_SOT_SMD:SOT-23");
      expect(symbol(name).hidePinNames).toBe(true);
    }
    expect(symbol("2N7002K").properties.Value).toBe("2N7002K");
  });

  test("the rest of the file reads as before", () => {
    const original = parseKicadSymbolLib(LIBRARY).symbols.find((s) => s.name === "BSS138")!;
    const { rawSource: _a, ...before } = original;
    const { rawSource: _b, ...after } = symbol("BSS138");
    expect(after).toEqual(before);
    const plain = "(kicad_symbol_lib (version 1))";
    expect(flattenDerivedSymbols(plain).content).toBe(plain);
  });
});

describe("saving a KiCad symbol", () => {
  test("a derived symbol imports whole", async () => {
    const { symbols } = await inspect();
    expect(symbols.find((s) => s.name === "2N7002")!.pinCount).toBe(3);
    expect((await importSymbol("2N7002")).status).toBe(201);
  });

  test("a missing parent is named, before and at import", async () => {
    const { warnings } = await inspect();
    expect(warnings.filter((w) => w.code === "symbol_parent_missing").map((w) => w.itemName)).toEqual(["LOST", "LOOP"]);
    const lost = await importSymbol("LOST");
    expect(lost.status).toBe(400);
    expect(lost.detail).toContain('based on "ELSEWHERE"');
  });

  test("a symbol without pins, or with one number twice, is refused", async () => {
    expect((await importSymbol("LOGO")).detail).toContain("has no pins");
    expect((await importSymbol("TWICE")).detail).toContain("Pins VIN and GND both use number 1");
  });
});

describe("saving a drawn component", () => {
  const drawnPin = (number: string, name = number) => ({
    id: crypto.randomUUID(), name, number, electricalType: "passive",
    positionMm: { x: 0, y: 0 }, lengthMm: 2.54, rotationDeg: 0, unit: 1, hidden: false,
  });
  const pad = (number: string, x: number, extra: Record<string, unknown> = {}) => ({
    id: `p${number}`, number, shape: "rect", centerMm: { x, y: 0 },
    widthMm: 1, heightMm: 1, rotationDeg: 0, layer: "F.Cu", ...extra,
  });
  const draw = async (pins: unknown[], pads: unknown[]) => {
    const response = await send("drawn", {
      drawnSymbol: { referencePrefix: "U", source: { name: "S", pins, graphics: [], labels: [], warnings: [] } },
      footprintMode: "drawn",
      drawnFootprint: {
        source: { name: "F", pads, graphics: [], labels: [], warnings: [] },
        metadata: { name: "F", mountType: "smd", packageCode: { imperial: null, metric: null }, tags: [] },
      },
      component: { name: "Drawn", description: "" },
    });
    return { status: response.status, detail: ((await response.json()) as { detail?: string }).detail ?? "" };
  };

  test("refuses what can't be placed or made", async () => {
    const pads = [pad("1", 0), pad("2", 3)];
    expect((await draw([drawnPin("1"), drawnPin("2")], pads)).status).toBe(201);
    expect((await draw([drawnPin("1", "VIN"), drawnPin("1", "GND")], pads)).detail).toContain("VIN and GND");
    expect((await draw([drawnPin("1")], [pad("1", 0, { widthMm: 0 })])).detail).toContain("above zero");
    expect((await draw([drawnPin("1")], [pad("1", 0, { drillDiameterMm: 1 })])).detail).toContain("larger than its hole");
  });
});
