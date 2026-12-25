/**
 * What a KiCad board says about one placed part and not about its footprint:
 * whether it is bought and placed, and where its name is printed. R1, R5, R6,
 * R7 and R8 share one library footprint, so nothing may come from the first one.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { zipSync } from "fflate";
import type { DesignerPcbProjection, DesignerSchematicProjection } from "../../../sdks";
import { buildBomCsv, buildBomProjection } from "../../../modules/designer/backend/export/bom/writer";
import { buildPnpCsv } from "../../../modules/designer/backend/export/pnp/writer";
import { transformPadCenterMm } from "../../../shared/pcb-geometry/pad-geometry";
import { printedReference } from "../../../shared/rendering/pcb/reference-text";
import { bootDesignerRuntime } from "./helpers/designer-runtime";

interface Part {
  ref: string;
  /** `(at …)` of the footprint. */
  at: string;
  back?: boolean;
  attr?: string;
  /** Extra tokens of the schematic symbol. */
  symbol?: string;
  /** The reference text node of the footprint. */
  name: string;
}

const property = (ref: string, rest: string) => `(property "Reference" "${ref}" ${rest})`;
const font = (size: number, more = "") => `(effects (font (size ${size} ${size}) (thickness 0.15)) ${more})`;

const PARTS: Part[] = [
  { ref: "R1", at: "20 10", name: property("R1", `(at 0 -1.65 0) (layer "F.SilkS") ${font(1)}`) },
  { ref: "R2", at: "30 10 90", attr: "dnp", name: property("R2", `(at 2 0 90) (layer "F.SilkS") ${font(0.8)}`) },
  {
    ref: "R3", at: "40 10", back: true, attr: "exclude_from_bom",
    name: property("R3", `(at 1 2.5 0) (layer "B.SilkS") ${font(1, "(justify mirror)")}`),
  },
  { ref: "R4", at: "50 10", attr: "exclude_from_pos_files", name: property("R4", `(at 0 -1.65 0) (layer "F.SilkS") (hide yes) ${font(1)}`) },
  { ref: "R5", at: "60 10", symbol: "(dnp yes)", name: property("R5", `(at 0 0 0) (layer "F.Fab") ${font(1)}`) },
  { ref: "R6", at: "70 10", symbol: "(in_bom no)", name: property("R6", `(at 0 -2 0) (layer "F.SilkS") ${font(1, "(justify left bottom)")}`) },
  // KiCad 6 and 7.
  { ref: "R7", at: "80 10", name: `(fp_text reference "R7" (at 3 0) (layer "F.SilkS") ${font(1)})` },
  {
    ref: "R8", at: "90 20 90", back: true,
    name: property("R8", `(at 2 1 90) (layer "B.SilkS") ${font(1, "(justify left top mirror)")}`),
  },
];

function projectZip(): Uint8Array {
  const symbols = PARTS.map(({ ref, symbol }, i) => `
    (symbol (lib_id "Device:R") (at ${20 + i * 20} 60 0) (unit 1) ${symbol ?? ""} (uuid "00000000-0000-0000-0000-00000000000${i}")
      (property "Reference" "${ref}" (at 0 0 0)) (property "Value" "10k" (at 0 0 0)))`);
  const footprints = PARTS.map(({ ref, at, back, attr, name }) => {
    const side = back ? "B" : "F";
    // A board file adds the angle of the footprint to that of its pads.
    const angle = at.split(" ")[2] ?? 0;
    return `
    (footprint "Resistor_SMD:R_0805_2012Metric" (layer "${side}.Cu") (at ${at}) ${name}
      (property "Value" "10k" (at 0 0 0) (layer "${side}.Fab"))
      (attr smd ${attr ?? ""})
      (pad "1" smd rect (at -0.95 0 ${angle}) (size 1 1.25) (layers "${side}.Cu" "${side}.Mask" "${side}.Paste") (net 1 "${ref}_A"))
      (pad "2" smd rect (at 0.95 0 ${angle}) (size 1 1.25) (layers "${side}.Cu" "${side}.Mask" "${side}.Paste") (net 2 "${ref}_B")))`;
  });
  const files = {
    "parts.kicad_pro": JSON.stringify({ meta: { filename: "parts.kicad_pro", version: 1 } }),
    "parts.kicad_sch": `(kicad_sch (version 20231120) (generator eeschema)
      (lib_symbols (symbol "Device:R" (property "Reference" "R" (at 0 0 0)) (property "Value" "R" (at 0 0 0))
        (symbol "R_1_1" (pin passive line (at -3.81 0 0) (length 1.27) (name "~") (number "1"))
          (pin passive line (at 3.81 0 0) (length 1.27) (name "~") (number "2")))))
      ${symbols.join("")})`,
    "parts.kicad_pcb": `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user)) ${footprints.join("")}
      (gr_rect (start 0 0) (end 100 40) (layer "Edge.Cuts") (width 0.05)))`,
  };
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, new TextEncoder().encode(text)])));
}

let pcb: DesignerPcbProjection;
let schematic: DesignerSchematicProjection;
beforeAll(async () => {
  const { sdk } = await bootDesignerRuntime("kicad-import-parts");
  const { designId } = await sdk.commitKicadProject({ archiveFileName: "parts.zip", archiveBytes: projectZip() });
  pcb = (await sdk.getPcbProjection(designId))!;
  schematic = (await sdk.getSchematicProjection(designId))!;
});

/** Centre on the board and height of the printed name; null when none is printed. */
function printed(ref: string): { x: number; y: number; heightMm: number } | null {
  const placement = pcb.placements.find((p) => p.reference === ref)!;
  const label = printedReference(placement.footprint.preview);
  if (!label) return null;
  expect([label.anchorX, label.anchorY]).toEqual(["center", "middle"]);
  const at = transformPadCenterMm(label.at, placement.rotationDeg, placement.mirrored);
  const round = (v: number) => Math.round(v * 1e4) / 1e4;
  return { x: round(placement.positionMm.x + at.x), y: round(placement.positionMm.y + at.y), heightMm: label.fontSizeMm };
}

describe("KiCad project import, what belongs to one placed part", () => {
  test("the reference name keeps its place, size and visibility", () => {
    // KiCad's board coordinates with y negated.
    expect(printed("R1")).toEqual({ x: 20, y: -8.35, heightMm: 1 });
    expect(printed("R2")).toEqual({ x: 30, y: -8, heightMm: 0.8 });
    expect(printed("R3")).toEqual({ x: 41, y: -12.5, heightMm: 1 });
    expect(printed("R4")).toBeNull();
    expect(printed("R5")).toBeNull();
    // Left and bottom justified: two letters of 1 mm to the right of and above (70, -8).
    expect(printed("R6")).toEqual({ x: 71, y: -7.5, heightMm: 1 });
    expect(printed("R7")).toEqual({ x: 83, y: -10, heightMm: 1 });
    // KiCad turns (2, 1) by 90 degrees to (1, -2): the corner is at (91, 18). Read from
    // below, the two letters run down from it and stand to its right.
    expect(printed("R8")).toEqual({ x: 91.5, y: -19, heightMm: 1 });
  });

  test("a name in the place of the library footprint needs no entry of its own", () => {
    const shared = ["R1", "R5", "R6", "R7", "R8"].map((ref) => pcb.placements.find((p) => p.reference === ref)!);
    expect(new Set(shared.map((p) => p.footprint.footprintId)).size).toBe(1);
    expect(pcb.placements.find((p) => p.reference === "R1")!.referenceText).toBeUndefined();
  });

  test("parts kept out of the BOM, the position file or the assembly stay out", () => {
    const { rows } = buildBomProjection(pcb, schematic);
    const refs = (dnp: boolean) => rows.filter((row) => row.dnp === dnp).map((row) => row.refdesList);
    expect({ bought: refs(false), dnp: refs(true) }).toEqual({ bought: ["R1,R4,R7,R8"], dnp: ["R2,R5"] });
    expect(buildBomCsv(pcb, schematic)).toMatch(/"R2,R5".*yes/);
    const placed = buildPnpCsv(pcb, schematic).split("\r\n").slice(1, -1).map((line) => line.split(",")[0]);
    expect(placed).toEqual(["R1", "R3", "R6", "R7", "R8"]);
  });
});
