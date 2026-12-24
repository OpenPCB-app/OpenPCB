/**
 * An imported KiCad schematic must be the same circuit: the same parts, and
 * every pin on the net where KiCad has it. The expected nets are those that
 * KiCad 7.0.11 (`kicad-cli sch export netlist`) gives for these sheets.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { zipSync } from "fflate";
import type {
  DesignerPcbProjection,
  DesignerSchematicProjection,
  DesignerSDK,
  KicadProjectImportWarning,
} from "../../../sdks";
import { unitPins } from "../../../shared/schematic-routing/wire-obstacles";
import { buildBomProjection } from "../../../modules/designer/backend/export/bom/writer";
import { bootDesignerRuntime } from "./helpers/designer-runtime";

type At = [x: number, y: number];

const ROOT = "10000000-0000-0000-0000-000000000000";
const uuid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

const pin = (type: string, number: string, name: string, [x, y]: At, hide = "") =>
  `(pin ${type} line (at ${x} ${y} 0) (length 0) ${hide} (name "${name}") (number "${number}"))`;
const define = (libId: string, units: Record<string, string>, flags = "") => {
  const name = libId.split(":").at(-1);
  const bodies = Object.entries(units).map(([unit, pins]) => `(symbol "${name}_${unit}" ${pins})`);
  return `(symbol "${libId}" ${flags} (property "Reference" "U" (at 0 0 0)) (property "Value" "${name}" (at 0 0 0)) ${bodies.join(" ")})`;
};

/** One test point; its pin is where the symbol stands. */
const TP = define("T:TP", { "1_1": pin("passive", "1", "~", [0, 0]) });
const GND = define("power:GND", { "1_1": pin("power_in", "1", "GND", [0, 0], "hide") }, "(power)");
const PWR_FLAG = define("power:PWR_FLAG", { "1_1": pin("power_out", "1", "pwr", [0, 0]) }, "(power)");

interface SymbolOptions {
  libId?: string;
  libName?: string;
  value?: string;
  unit?: number;
  angle?: number;
  mirror?: "x" | "y";
  uuid?: string;
  /** Reference per instance path; the same everywhere when left out. */
  refs?: Record<string, string>;
  extra?: string;
}

const place = (ref: string, [x, y]: At, o: SymbolOptions = {}) => {
  const libId = o.libId ?? "T:TP";
  const rows = Object.entries(o.refs ?? {}).map(
    ([path, reference]) => `(path "/${ROOT}${path}" (reference "${reference}") (unit ${o.unit ?? 1}))`,
  );
  return `(symbol (lib_id "${libId}") ${o.libName ? `(lib_name "${o.libName}")` : ""} (at ${x} ${y} ${o.angle ?? 0})
    ${o.mirror ? `(mirror ${o.mirror})` : ""} (unit ${o.unit ?? 1}) ${o.extra ?? "(in_bom yes) (on_board yes)"} (uuid "${o.uuid ?? crypto.randomUUID()}")
    (property "Reference" "${ref}" (at 0 0 0)) (property "Value" "${o.value ?? libId.split(":")[1]}" (at 0 0 0))
    (instances (project "p" ${rows.join(" ")})))`;
};
const wire = (...points: At[]) =>
  points.slice(1).map((to, i) => `(wire (pts (xy ${points[i]!.join(" ")}) (xy ${to.join(" ")})))`).join(" ");
const bus = (...points: At[]) => `(bus (pts ${points.map((p) => `(xy ${p.join(" ")})`).join(" ")}))`;
const label = (text: string, [x, y]: At) => `(label "${text}" (at ${x} ${y} 0))`;
const hier = (text: string, [x, y]: At) => `(hierarchical_label "${text}" (shape input) (at ${x} ${y} 0))`;
const global = (text: string, [x, y]: At) => `(global_label "${text}" (shape input) (at ${x} ${y} 0))`;
const gnd = (at: At) => place("#PWR01", at, { libId: "power:GND" });
/** KiCad keeps the pins of a sheet on its edge: here the left one, x = 50. */
const sheet = (name: string, file: string, id: string, pins: Array<[string, At]>) =>
  `(sheet (at 50 ${(pins[0]?.[1][1] ?? 5) - 5}) (size 20 20) (uuid "${id}") (property "Sheetname" "${name}" (at 0 0 0)) (property "Sheetfile" "${file}" (at 0 0 0))
    ${pins.map(([text, [x, y]]) => `(pin "${text}" input (at ${x} ${y} 180))`).join(" ")})`;
const sch = (symbols: string[], items: string[], version = 20230121) =>
  `(kicad_sch (version ${version}) (generator eeschema) (uuid "${ROOT}") (lib_symbols ${[TP, GND, PWR_FLAG, ...symbols].join(" ")}) ${items.join(" ")})`;
const pcb = (footprints: string[] = []) => `(kicad_pcb (version 20221018) (generator pcbnew)
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user)) (net 0 "") (net 1 "A") (net 2 "B") ${footprints.join(" ")}
  (gr_rect (start 0 0) (end 100 80) (layer "Edge.Cuts") (width 0.05)))`;

interface Imported {
  schematic: DesignerSchematicProjection;
  board: DesignerPcbProjection;
  warnings: KicadProjectImportWarning[];
  /** `TP1.1 TP2.1` per net with two pins or more, by net name. */
  nets: Record<string, string>;
}

let sdk: DesignerSDK;
beforeAll(async () => {
  ({ sdk } = await bootDesignerRuntime("kicad-schematic-nets"));
});

async function load(files: Record<string, string>): Promise<Imported> {
  const all = {
    "p.kicad_pro": JSON.stringify({ meta: { version: 1 } }),
    "p.kicad_pcb": pcb(),
    ...files,
  };
  const { designId, warnings } = await sdk.commitKicadProject({
    archiveFileName: "p.zip",
    archiveBytes: zipSync(
      Object.fromEntries(Object.entries(all).map(([name, text]) => [`p/${name}`, new TextEncoder().encode(text)])),
    ),
  });
  const schematic = (await sdk.getSchematicProjection(designId))!;
  const names = new Map(
    schematic.parts.flatMap((part) => part.pins.map((each) => [each.id, `${part.reference}.${each.number}`])),
  );
  return {
    schematic,
    board: (await sdk.getPcbProjection(designId))!,
    warnings,
    nets: Object.fromEntries(
      schematic.nets
        .filter((net) => net.pinIds.length > 1)
        .map((net) => [net.name, net.pinIds.map((id) => names.get(id)!).sort().join(" ")]),
    ),
  };
}

const codes = ({ warnings }: Imported) => warnings.map((warning) => warning.code);
const part = ({ schematic }: Imported, reference: string) =>
  schematic.parts.find((each) => each.reference === reference)!;

describe("sheets", () => {
  const [ONE, TWO] = [uuid(1), uuid(2)];
  let imported: Imported;
  beforeAll(async () => {
    const refs = (a: string, b: string) => ({ refs: { [`/${ONE}`]: a, [`/${TWO}`]: b } });
    imported = await load({
      "p.kicad_sch": sch([], [
        sheet("one", "sub/channel.kicad_sch", ONE, [["IN", [50, 10]], ["OUT", [50, 20]]]),
        sheet("two", "sub/channel.kicad_sch", TWO, [["IN", [50, 40]], ["OUT", [50, 50]]]),
        // OUT of the first channel feeds the second, under a name of its own.
        place("TP1", [40, 10]), wire([40, 10], [50, 10]),
        wire([50, 20], [60, 20], [60, 40], [50, 40]), label("LINK", [60, 30]),
        // Not on the sheet pin of the same name: that name counts in the sheet only.
        place("TP2", [10, 70]), label("OUT", [10, 70]), place("TP3", [20, 70]), label("OUT", [20, 70]),
        // A local label of the same name as one in the channels.
        place("TP4", [10, 80]), label("MID", [10, 80]), place("TP5", [20, 80]), label("MID", [20, 80]),
        place("TP6", [30, 80]), label("mid", [30, 80]), place("TP7", [40, 80]), label("mid", [40, 80]),
        place("TP8", [10, 90]), gnd([10, 90]), place("TP9", [20, 90]), global("BUSY", [20, 90]),
      ]),
      "sub/channel.kicad_sch": sch([], [
        place("TP?", [10, 10], refs("TP11", "TP21")), hier("IN", [10, 10]),
        place("TP?", [10, 20], refs("TP12", "TP22")), hier("OUT", [10, 20]),
        place("TP?", [10, 30], refs("TP13", "TP23")), label("MID", [10, 30]),
        place("TP?", [20, 30], refs("TP14", "TP24")), label("MID", [20, 30]),
        place("TP?", [10, 40], refs("TP15", "TP25")), gnd([10, 40]),
        place("TP?", [10, 50], refs("TP16", "TP26")), global("BUSY", [10, 50]),
      ]),
      "old.kicad_sch": sch([], [place("TP99", [10, 10])]),
    });
  });

  test("a file used twice is two sheets with their own parts and local nets", () => {
    expect(imported.schematic.parts.map((each) => each.reference).sort()).toEqual([
      "TP1", "TP11", "TP12", "TP13", "TP14", "TP15", "TP16", "TP2", "TP21", "TP22",
      "TP23", "TP24", "TP25", "TP26", "TP3", "TP4", "TP5", "TP6", "TP7", "TP8", "TP9",
    ]);
    expect(imported.nets).toEqual({
      IN: "TP1.1 TP11.1",
      LINK: "TP12.1 TP21.1",
      "/OUT": "TP2.1 TP3.1",
      "/MID": "TP4.1 TP5.1",
      "/mid_2": "TP6.1 TP7.1",
      "/one/MID": "TP13.1 TP14.1",
      "/two/MID": "TP23.1 TP24.1",
      GND: "TP15.1 TP25.1 TP8.1",
      BUSY: "TP16.1 TP26.1 TP9.1",
    });
  });

  test("the sheets do not lie on top of each other", () => {
    const xs = (references: string[]) => references.map((each) => part(imported, each).positionNm.x);
    expect(Math.min(...xs(["TP11", "TP14"]))).toBeGreaterThan(Math.max(...xs(["TP1", "TP7"])));
    expect(Math.min(...xs(["TP21", "TP24"]))).toBeGreaterThan(Math.max(...xs(["TP11", "TP14"])));
  });

  test("the report names what changed and the file that is not used", () => {
    const messageOf = (code: string) => imported.warnings.find((warning) => warning.code === code)?.message;
    expect(messageOf("sheet_unreferenced")).toContain("old.kicad_sch");
    expect(messageOf("label_scoped")).toContain("MID on /one/ is /one/MID");
    expect(codes(imported)).not.toContain("schematic_nets_differ");
  });

  test("a sheet without its file is named", async () => {
    const missing = await load({
      "p.kicad_sch": sch([], [place("TP1", [10, 10]), sheet("power", "power.kicad_sch", ONE, [])]),
    });
    expect(missing.warnings.find((warning) => warning.code === "sheet_file_missing")?.message)
      .toContain("/power (power.kicad_sch)");
  });
});

describe("buses", () => {
  const CHILD = uuid(1);
  const taps = (names: string[], first: number, at: At) =>
    names.flatMap((name, i): string[] => {
      const p: At = [at[0], at[1] + 10 * i];
      return [place(`TP${first + i}`, p), label(name, p)];
    });

  test("members reach another sheet by position, group members by name", async () => {
    const imported = await load({
      "p.kicad_sch": sch([], [
        `(bus_alias "LINK" (members "DP" "DM"))`,
        sheet("sub", "sub.kicad_sch", CHILD, [["D[0..1]", [50, 10]], ["USB{LINK}", [50, 20]]]),
        bus([20, 10], [50, 10]), label("A[4..5]", [30, 10]), ...taps(["A4", "A5"], 1, [10, 100]),
        bus([20, 20], [50, 20]), label("PORT{LINK}", [30, 20]), ...taps(["PORT.DP", "PORT.DM"], 3, [20, 100]),
        `(netclass_flag "" (length 2.54) (shape round) (at 40 95 0) (property "Netclass" "Fast" (at 0 0 0)))`,
        // A named wire into the bus: its label goes to the end that would hang loose.
        place("TP6", [40, 100]), wire([40, 100], [40, 90]), label("A6", [40, 95]), "(bus_entry (at 40 90) (size 2.54 -2.54))",
        bus([42.54, 87.46], [42.54, 10]),
        // A wire that enters the bus without a name takes no member of it.
        place("TP5", [30, 100]), wire([30, 100], [30, 90]), "(bus_entry (at 30 90) (size 2.54 -2.54))",
        bus([32.54, 87.46], [32.54, 10]),
      ]),
      "sub.kicad_sch": sch([], [
        bus([20, 10], [50, 10]), hier("D[0..1]", [20, 10]), ...taps(["D0", "D1"], 11, [10, 100]),
        bus([20, 20], [50, 20]), hier("USB{LINK}", [20, 20]), ...taps(["USB.DP", "USB.DM"], 13, [20, 100]),
      ]),
    });
    expect(imported.nets).toEqual({
      A4: "TP1.1 TP11.1",
      A5: "TP12.1 TP2.1",
      "PORT.DP": "TP13.1 TP3.1",
      "PORT.DM": "TP14.1 TP4.1",
    });
    expect(imported.warnings.find((warning) => warning.code === "kicad_netclass_flag_unsupported")?.message)
      .toContain(": /.");
    expect(imported.schematic.labels.find((each) => each.text === "A6")!.positionNm).toEqual({ x: 40e6, y: -90e6 });
    expect(imported.warnings.find((warning) => warning.code === "schematic_bus_not_drawn")?.message)
      .toContain("/, /sub/");
  });
});

describe("a bus that only a sheet pin names", () => {
  const [ONE, TWO] = [uuid(1), uuid(2)];
  const child = (first: number, file = "D") => sch([], [
    bus([20, 10], [50, 10]), hier(`${file}[0..1]`, [20, 10]),
    place(`TP${first}`, [10, 100]), label(`${file}0`, [10, 100]), place(`TP${first + 1}`, [10, 110]), label(`${file}1`, [10, 110]),
  ]);
  const taps = [place("TP1", [10, 100]), label("D0", [10, 100]), place("TP2", [10, 110]), label("D1", [10, 110])];

  test("has the members of the pin on its own sheet too", async () => {
    const { nets } = await load({
      "p.kicad_sch": sch([], [sheet("one", "d.kicad_sch", ONE, [["D[0..1]", [50, 10]]]), bus([20, 10], [50, 10]), ...taps]),
      "d.kicad_sch": child(11),
    });
    expect(Object.values(nets).sort()).toEqual(["TP1.1 TP11.1", "TP12.1 TP2.1"]);
  });

  test("goes by the first of two pins", async () => {
    const { nets } = await load({
      "p.kicad_sch": sch([], [
        sheet("one", "e.kicad_sch", ONE, [["E[0..1]", [50, 10]]]), sheet("two", "d.kicad_sch", TWO, [["D[0..1]", [50, 40]]]),
        bus([50, 10], [20, 10], [20, 40], [50, 40]), ...taps, place("TP3", [10, 120]), label("E0", [10, 120]),
      ]),
      "d.kicad_sch": child(11), "e.kicad_sch": child(21, "E"),
    });
    expect(Object.values(nets).sort()).toEqual(["TP1.1 TP11.1 TP21.1", "TP12.1 TP2.1 TP22.1"]);
  });

  test("takes no name that a second bus of the sheet has", async () => {
    const { nets } = await load({
      "p.kicad_sch": sch([], [
        sheet("one", "d.kicad_sch", ONE, [["D[0..1]", [50, 10]]]), sheet("two", "e.kicad_sch", TWO, [["D[0..1]", [50, 40]]]),
        bus([20, 10], [50, 10]), bus([20, 40], [50, 40]), ...taps,
      ]),
      "d.kicad_sch": child(11), "e.kicad_sch": child(21),
    });
    expect(nets).toEqual({});
  });
});

describe("power", () => {
  const HIDDEN = define("T:HID", {
    "1_1": `${pin("passive", "1", "A", [0, 0])} ${pin("power_in", "2", "VDD", [0, 5], "hide")}`,
  });
  // The value says 3,3V and the pin 3.3V, as in one of KiCad's own demos.
  const RAIL = define("T:3V3", { "1_1": pin("power_in", "1", "+3.3V", [0, 0], "hide") }, "(power)");
  const sheetOf = (version: number) => sch([HIDDEN, RAIL], [
    place("U1", [10, 10], { libId: "T:HID" }), place("U2", [30, 10], { libId: "T:HID" }),
    place("TP1", [50, 10]), global("VDD", [50, 10]),
    place("TP2", [10, 30]), place("#PWR02", [10, 30], { libId: "T:3V3", value: "+3,3V" }),
    place("TP3", [30, 30]), global("+3.3V", [30, 30]),
  ], version);

  test("a hidden power pin is on the net of its name", async () => {
    const { nets } = await load({ "p.kicad_sch": sheetOf(20230121) });
    expect(nets).toEqual({ VDD: "TP1.1 U1.2 U2.2", "+3.3V": "TP2.1 TP3.1" });
  });

  test("from KiCad 8 on the value of a power symbol names the net", async () => {
    const { nets } = await load({ "p.kicad_sch": sheetOf(20231120) });
    expect(nets).toEqual({ VDD: "TP1.1 U1.2 U2.2" });
  });

  test("a power flag or a repeated supply pin leaves no loose wire or port behind", async () => {
    const gate = define("T:GATE", {
      "0_1": pin("power_in", "14", "V", [0, 5]),
      "1_1": pin("passive", "1", "A", [0, 0]),
      "2_1": pin("passive", "4", "A", [0, 0]),
    });
    const vcc = (at: At) => place("#PWR01", at, { libId: "T:VCC", value: "VCC" });
    const { schematic, nets } = await load({
      "p.kicad_sch": sch([gate, define("T:VCC", { "1_1": pin("power_in", "1", "VCC", [0, 0], "hide") }, "(power)")], [
        place("U1", [10, 10], { libId: "T:GATE", unit: 1 }), vcc([10, 5]),
        place("U1", [30, 10], { libId: "T:GATE", unit: 2 }), vcc([30, 5]),
        place("TP1", [50, 5]), vcc([50, 5]),
        place("TP2", [70, 5]), gnd([70, 5]),
        // One flag at the end of a corner, one beside a ground symbol without a part.
        wire([50, 5], [60, 5], [60, 15]), place("#FLG01", [60, 15], { libId: "power:PWR_FLAG" }),
        gnd([80, 5]), wire([80, 5], [80, 15]), place("#FLG02", [80, 15], { libId: "power:PWR_FLAG" }),
      ]),
    });
    expect(nets).toEqual({ VCC: "TP1.1 U1.14" });
    expect(schematic.wires).toEqual([]);
    expect(schematic.primitives.map((each) => each.kind).sort()).toEqual(["gnd", "pwr", "pwr"]);
  });

  test("a supply pin that the units have on different nets is reported", async () => {
    const gate = define("T:GATE", {
      "0_1": pin("passive", "14", "V", [0, 5]),
      "1_1": pin("passive", "1", "A", [0, 0]),
      "2_1": pin("passive", "4", "A", [0, 0]),
    });
    const { warnings } = await load({
      "p.kicad_sch": sch([gate], [
        place("U1", [10, 10], { libId: "T:GATE", unit: 1 }), global("V1", [10, 5]),
        place("U1", [30, 10], { libId: "T:GATE", unit: 2 }), global("V2", [30, 5]),
      ]),
    });
    expect(warnings.find((warning) => warning.code === "schematic_nets_differ")?.message).toContain("U1.14 (unit 2)");
  });

  test("a power symbol of a project library is one without a # reference too", async () => {
    const { schematic } = await load({
      "p.kicad_sch": sch([RAIL], [place("TP1", [10, 10]), place("U", [10, 10], { libId: "T:3V3", value: "" })]),
    });
    expect(schematic.parts.map((each) => each.reference)).toEqual(["TP1"]);
    expect(schematic.nets.map((net) => net.name)).toEqual(["+3.3V"]);
  });

  test("no-connect markers and power flags keep their meaning for the check", async () => {
    const supplied = define("T:IC", {
      "1_1": `${pin("power_in", "1", "V", [0, 0])} ${pin("input", "2", "IN", [0, 5])} ${pin("output", "3", "Q", [0, 10])}`,
    });
    const imported = await load({
      "p.kicad_sch": sch([supplied], [
        place("U1", [10, 20], { libId: "T:IC" }), place("TP1", [30, 20]), wire([10, 20], [20, 20], [30, 20]),
        place("#FLG01", [20, 20], { libId: "power:PWR_FLAG" }), "(junction (at 20 20))",
        "(no_connect (at 10 15))", "(no_connect (at 10 10))", "(no_connect (at 90 90))",
      ]),
    });
    const intents = part(imported, "U1").pins.map((each) => [each.number, each.electricalIntent ?? null]);
    expect(intents).toContainEqual(["2", "no_connect"]);
    expect(intents).toContainEqual(["3", "no_connect"]);
    const report = (await sdk.runErc(imported.schematic.designId))!;
    expect(report.violations.map((each) => each.code).filter((code) => !code.startsWith("MISSING_FOOTPRINT")))
      .toEqual([]);
    expect(imported.warnings.find((warning) => warning.code === "no_connect_without_pin")?.message)
      .toContain("1 on /");
  });

  test("a no-connect marker at the end of a wire means the pins on that wire", async () => {
    const imported = await load({
      "p.kicad_sch": sch([], [
        place("TP1", [10, 10]), wire([10, 10], [20, 10]), "(no_connect (at 20 10))",
        // KiCad: "a pin with a no-connect flag is connected".
        place("TP2", [10, 30]), wire([10, 30], [20, 30], [30, 30]), place("TP3", [30, 30]),
        wire([20, 30], [20, 40]), "(no_connect (at 20 40))",
      ]),
    });
    expect(imported.nets).toEqual({ [Object.keys(imported.nets)[0]!]: "TP2.1 TP3.1" });
    expect(imported.schematic.wires).toHaveLength(2);
    const report = (await sdk.runErc(imported.schematic.designId))!;
    expect(report.violations.filter((each) => each.code !== "MISSING_FOOTPRINT").map((each) => each.message)).toEqual([
      "TP2.1 is marked no-connect but is connected", "TP3.1 is marked no-connect but is connected",
    ]);
  });
});

describe("parts", () => {
  // Pins 4 and 8 belong to both units; KiCad draws them on each.
  const DUAL = define("T:DUAL", {
    "0_1": `${pin("power_in", "8", "V+", [0, 7.62])} ${pin("power_in", "4", "V-", [0, -7.62])}`,
    "1_1": `${pin("input", "3", "+", [-7.62, 2.54])} ${pin("output", "1", "~", [7.62, 0])}`,
    "2_1": `${pin("input", "5", "+", [-7.62, 2.54])} ${pin("output", "7", "~", [7.62, 0])}`,
  });

  test("the units of a part are one part, each where it is drawn", async () => {
    const imported = await load({
      "p.kicad_sch": sch([DUAL], [
        place("U1", [50, 50], { libId: "T:DUAL", unit: 1 }),
        // Turned by 90 degrees and mirrored: +5 lands at (102.54, 57.62), 7 at (100, 42.38).
        place("U1", [100, 50], { libId: "T:DUAL", unit: 2, angle: 90, mirror: "y" }),
        // The supply is wired at the second unit only.
        place("TP1", [107.62, 60]), wire([107.62, 50], [107.62, 60]),
        place("TP2", [92.38, 60]), wire([92.38, 50], [92.38, 60]),
        place("TP3", [102.54, 70]), wire([102.54, 57.62], [102.54, 70]),
        place("TP4", [57.62, 60]), wire([57.62, 50], [57.62, 60]),
        place("TP5", [100, 30]), wire([100, 42.38], [100, 30]),
      ]),
    });
    expect(imported.schematic.parts.filter((each) => each.reference.startsWith("U"))).toHaveLength(1);
    expect(Object.values(imported.nets).sort()).toEqual([
      "TP1.1 U1.8", "TP2.1 U1.4", "TP3.1 U1.5", "TP4.1 U1.1", "TP5.1 U1.7",
    ]);
    expect(imported.board.placements.filter((each) => each.reference.startsWith("U"))).toHaveLength(1);
    expect(codes(imported)).not.toContain("schematic_nets_differ");
    const drawn = part(imported, "U1");
    for (const { number, localPositionNm } of drawn.pins) {
      const { anchor } = drawn.symbol.preview.pins.find((each) => each.number === number)!;
      expect({ x: Math.round(anchor.x * 1e6), y: Math.round(anchor.y * 1e6) }).toEqual(localPositionNm);
    }
  });

  test("a pin that all units share belongs to the unit it is drawn on", async () => {
    const imported = await load({
      "p.kicad_sch": sch([DUAL], [
        place("U1", [50, 50], { libId: "T:DUAL", unit: 1 }), place("U1", [150, 50], { libId: "T:DUAL", unit: 2 }),
        wire([150, 42.38], [150, 30]), place("TP1", [150, 30]),
      ]),
    });
    // Else a wire would go around, and a click select, all that lies between the units.
    expect(unitPins(part(imported, "U1")).map((pins) => pins.map((each) => each.number).sort().join(" ")).sort())
      .toEqual(["1 3", "4 5 7 8"]);
  });

  test("a part has the body style and the pin functions that were chosen for it", async () => {
    const gate = define("T:GATE", {
      "0_0": pin("power_in", "14", "V", [0, 10]),
      "1_1": `${pin("input", "1", "A", [-5, 0]).slice(0, -1)} (alternate "CLK" output line))`,
      "1_2": `${pin("input", "1", "A", [-10, 5]).slice(0, -1)} (alternate "CLK" output line))`,
      "2_1": pin("input", "4", "B", [-5, 0]),
      "2_2": pin("input", "4", "B", [-10, 5]),
    });
    const imported = await load({
      "p.kicad_sch": sch([gate], [
        place("U1", [50, 50], { libId: "T:GATE", extra: `(convert 2) (pin "1" (alternate "CLK"))` }),
        place("U1", [90, 50], { libId: "T:GATE", unit: 2 }), place("U2", [130, 50], { libId: "T:GATE" }),
        place("TP1", [40, 45]), place("TP2", [45, 50]), place("TP3", [85, 50]), place("TP4", [125, 50]), place("TP5", [50, 40]),
      ]),
    });
    expect(Object.values(imported.nets).sort()).toEqual(["TP1.1 U1.1", "TP3.1 U1.4", "TP4.1 U2.1", "TP5.1 U1.14"]);
    const first = (reference: string) => part(imported, reference).pins.find((each) => each.number === "1")!;
    expect([first("U1").name, first("U1").electricalType]).toEqual(["CLK", "output"]);
    expect([first("U2").name, first("U2").electricalType]).toEqual(["A", "input"]);
  });

  test("a unit that KiCad does not place is reported and has no pins", async () => {
    const imported = await load({ "p.kicad_sch": sch([DUAL], [place("U1", [50, 50], { libId: "T:DUAL" })]) });
    expect(part(imported, "U1").pins.map((each) => each.number).sort()).toEqual(["1", "3", "4", "8"]);
    expect(imported.warnings.find((warning) => warning.code === "schematic_unit_not_placed")?.message).toContain("U1");
  });

  test("a changed copy of a library symbol belongs to the symbols that name it", async () => {
    const two = (a: string, b: string) => ({ "1_1": `${pin("passive", a, "A", [0, 0])} ${pin("passive", b, "B", [10, 0])}` });
    const imported = await load({
      "p.kicad_sch": sch([define("T:D", two("1", "2")), define("D_1", two("2", "1"))], [
        place("D1", [10, 10], { libId: "T:D" }), place("D2", [10, 30], { libId: "T:D", libName: "D_1" }),
        place("TP1", [10, 10]), place("TP2", [10, 30]),
      ]),
    });
    expect(Object.values(imported.nets).sort()).toEqual(["D1.1 TP1.1", "D2.2 TP2.1"]);
  });

  test("a part needs neither a footprint on the board nor a pin", async () => {
    const imported = await load({
      "p.kicad_sch": sch([define("T:HOLE", { "1_1": "(circle (center 0 0) (radius 1))" })], [
        place("TP1", [10, 10], { extra: "(in_bom no) (on_board yes)" }), place("H1", [30, 10], { libId: "T:HOLE" }),
        place("C1", [50, 10], { value: "${CAPACITY}", extra: `(in_bom yes) (on_board no) (dnp yes) (property "Capacity" "10u" (at 0 0 0))` }),
      ]),
      "p.kicad_pcb": pcb([
        `(footprint "T:MountingHole" (layer "F.Cu") (at 5 5) (property "Reference" "H1" (at 0 0 0) (layer "F.SilkS"))
          (pad "" np_thru_hole circle (at 0 0) (size 3 3) (drill 3) (layers "*.Cu" "*.Mask")))`,
      ]),
    });
    expect(imported.schematic.parts.map((each) => [each.reference, each.value]).sort()).toEqual([
      ["C1", "10u"], ["H1", "HOLE"], ["TP1", "TP"],
    ]);
    expect(imported.board.placements.find((each) => each.reference === "H1")!.positionMm).toEqual({ x: 5, y: -5 });
    const { rows } = buildBomProjection(imported.board, imported.schematic);
    expect(rows.map((row) => [row.refdesList, row.dnp]).sort()).toEqual([["C1", true], ["H1", false]]);
    const about = (code: string) => imported.warnings.find((warning) => warning.code === code)?.message;
    expect(about("schematic_part_without_footprint")).toContain(": TP1.");
    expect(about("schematic_symbol_not_on_board")).toContain(": C1.");
  });

  test("a board footprint belongs to the symbol it names, not to its reference", async () => {
    const footprint = (reference: string, symbol: string, net: number, x: number) =>
      `(footprint "T:PAD" (layer "F.Cu") (at ${x} 10) (property "Reference" "${reference}" (at 0 0 0) (layer "F.SilkS")) (path "/${symbol}")
        (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net ${net} "${"?AB"[net]}")))`;
    const [first, second] = [uuid(1), uuid(2)];
    // Annotated again in the schematic after the board was made: the names swapped.
    const { board, warnings } = await load({
      "p.kicad_sch": sch([], [
        place("TP1", [10, 10], { uuid: first }), global("A", [10, 10]),
        place("TP2", [30, 10], { uuid: second }), global("B", [30, 10]),
      ]),
      "p.kicad_pcb": pcb([footprint("TP2", first, 1, 10), footprint("TP1", second, 2, 20)]),
    });
    expect(board.placements.map((each) => [each.reference, each.positionMm.x]).sort()).toEqual([["TP1", 10], ["TP2", 20]]);
    expect(warnings.map((warning) => warning.code)).not.toContain("pcb_pads_mismatch");
  });

  test("values and references of older files come from the root sheet", async () => {
    const [CHILD, SYMBOL, RAIL] = [uuid(1), uuid(2), uuid(3)];
    const row = (path: string, reference: string, value: string) =>
      `(path "${path}" (reference "${reference}") (unit 1) (value "${value}") (footprint ""))`;
    const imported = await load({
      "p.kicad_sch": sch([], [
        sheet("sub", "sub.kicad_sch", CHILD, []),
        `(symbol_instances ${row(`/${CHILD}/${SYMBOL}`, "TP7", "probe")} ${row(`/${CHILD}/${RAIL}`, "#PWR01", "GND")})`,
      ], 20211123),
      "sub.kicad_sch": sch([], [
        place("U", [10, 10], { uuid: SYMBOL, value: "" }), place("U", [10, 10], { uuid: RAIL, libId: "power:GND", value: "" }),
      ], 20211123),
    });
    expect(imported.schematic.parts.map((each) => [each.reference, each.value])).toEqual([["TP7", "probe"]]);
    expect(imported.schematic.nets.map((net) => net.name)).toEqual(["GND"]);
  });
});

describe("names on one net", () => {
  test("a second name connects what it names, and stays visible beside the first", async () => {
    const { nets, schematic, warnings } = await load({
      "p.kicad_sch": sch([], [
        place("TP1", [10, 10]), wire([10, 10], [30, 10]), label("CLK", [15, 10]), label("SCK", [25, 10]),
        place("TP2", [10, 30]), label("CLK", [10, 30]), place("TP3", [30, 30]), label("SCK", [30, 30]),
      ]),
    });
    expect(nets).toEqual({ CLK: "TP1.1 TP2.1 TP3.1" });
    expect(schematic.labels.map((each) => each.text).sort()).toEqual(["CLK", "CLK", "CLK", "SCK"]);
    expect(schematic.netDiagnostics?.map((each) => each.code)).toEqual(["NET_NAME_CONFLICT"]);
    expect(warnings.map((warning) => warning.code)).toContain("label_scoped");
  });

  test("the net has KiCad's name where its second name needs a sheet in front", async () => {
    const both = (tp: string, x: number) => [
      place(tp, [x, 10]), wire([x, 10], [x + 20, 10]), label("B", [x + 5, 10]), label("VCC", [x + 15, 10]),
    ];
    const { nets } = await load({
      "p.kicad_sch": sch([], [
        ...both("TP1", 10), place("TP2", [40, 10]), label("B", [40, 10]), sheet("sub", "sub.kicad_sch", uuid(1), []),
      ]),
      "sub.kicad_sch": sch([], [place("TP3", [10, 10]), label("VCC", [10, 10]), place("TP4", [30, 10]), label("VCC", [30, 10])]),
    });
    expect(nets).toEqual({ B: "TP1.1 TP2.1", "/sub/VCC": "TP3.1 TP4.1" });
  });

  test("a power symbol names the net, also with a label of its name on it", async () => {
    const VCC = define("T:VCC", { "1_1": pin("power_in", "1", "VCC", [0, 0], "hide") }, "(power)");
    const { nets, schematic } = await load({
      "p.kicad_sch": sch([VCC], [
        place("TP1", [10, 10]), label("VCC", [10, 10]), place("#PWR01", [10, 10], { libId: "T:VCC" }),
        wire([10, 10], [30, 10]), place("TP2", [30, 10]), label("AUX", [30, 10]),
      ]),
    });
    expect(nets).toEqual({ VCC: "TP1.1 TP2.1" });
    expect(schematic.primitives.map((each) => each.kind)).toEqual(["pwr"]);
  });

  test("a label on a wire that leads nowhere else goes to its open end", async () => {
    const { nets, schematic } = await load({
      "p.kicad_sch": sch([], [
        place("TP1", [10, 10]), wire([10, 10], [30, 10]), label("CLK", [15, 10]),
        place("TP2", [10, 30]), wire([30, 30], [10, 30]), label("CLK", [15, 30]),
        // Both ends are taken here, so the label stays.
        place("TP3", [10, 50]), wire([10, 50], [30, 50]), place("TP4", [30, 50]), label("CLK", [15, 50]),
        // A wire without a name still ends in nothing.
        place("TP5", [10, 70]), wire([10, 70], [30, 70]),
      ]),
    });
    expect(nets).toEqual({ CLK: "TP1.1 TP2.1 TP3.1 TP4.1" });
    expect(schematic.labels.map(({ positionNm: { x, y } }) => [x / 1e6, -y / 1e6]).sort()).toEqual([
      [15, 50], [30, 10], [30, 30],
    ]);
    const { violations } = (await sdk.runErc(schematic.designId))!;
    expect(violations.filter((each) => each.code === "DANGLING_WIRE_END")).toHaveLength(1);
  });

  test("a net class reaches a net that the board doesn't have yet", async () => {
    const { schematic, board, warnings } = await load({
      "p.kicad_pro": JSON.stringify({
        meta: { version: 1 },
        net_settings: {
          classes: [{ name: "Default", track_width: 0.25 }, { name: "Fast", track_width: 0.5 }],
          netclass_assignments: { "/sub/CLK": "Fast" },
        },
      }),
      "p.kicad_sch": sch([], [sheet("sub", "sub.kicad_sch", uuid(1), [])]),
      "sub.kicad_sch": sch([], [place("TP1", [10, 10]), label("CLK", [10, 10])]),
    });
    const fast = board.board.netClasses.find((each) => each.name === "Fast")!;
    expect(board.board.perNetClassAssignments).toEqual({ [schematic.nets[0]!.id]: fast.id });
    expect(warnings.map((warning) => warning.code)).not.toContain("kicad_netclass_assignment_unknown_net");
  });

  test("a wire that ends on another without a junction is reported", async () => {
    // KiCad leaves the two apart; here a wire end joins the wire it touches.
    const { warnings } = await load({
      "p.kicad_sch": sch([], [
        place("TP1", [10, 10]), wire([10, 10], [30, 10]), place("TP2", [30, 10]),
        place("TP3", [20, 30]), wire([20, 30], [20, 10]),
      ]),
    });
    expect(warnings.find((warning) => warning.code === "schematic_nets_differ")?.message).toContain("TP3.1");
  });
});
