/**
 * The one KiCad → OpenPCB footprint conversion (KF1 §2, §4 row 1). Pad
 * coordinates are copied from KiCad's own libraries; the expectations come from
 * the package drawings (pins run counter-clockwise seen from above, pin 1 top
 * left), not from the converter.
 */
import { describe, expect, test } from "bun:test";
import { parseKicadFootprint } from "@openpcb/kicad-parsers";
import { classifyFootprintData } from "../../../modules/library/backend/import/footprint-frame-class";
import { canonicalKicadFootprint } from "../../../modules/library/backend/import/kicad-footprint-canonical";
import { placementCourtyardWorldMm } from "../../../shared/pcb-geometry/courtyard";
import { placement } from "./helpers/drc-fixtures";

type P = [number: string, x: number, y: number];

const smd = ([number, x, y]: P, extra = "") =>
  `(pad "${number}" smd roundrect (at ${x} ${y}) (size 1 0.6) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) ${extra})`;
const footprint = (body: string) =>
  `(footprint "T" (version 20240108) (generator "pcbnew") (layer "F.Cu") (attr smd) ${body})`;
const convert = (body: string) =>
  canonicalKicadFootprint(parseKicadFootprint(footprint(body)));

const PACKAGES: Record<string, P[]> = {
  // Package_SO:SOIC-8_3.9x4.9mm_P1.27mm
  "SOIC-8": [
    ["1", -2.475, -1.905], ["2", -2.475, -0.635], ["3", -2.475, 0.635], ["4", -2.475, 1.905],
    ["5", 2.475, 1.905], ["6", 2.475, 0.635], ["7", 2.475, -0.635], ["8", 2.475, -1.905],
  ],
  // Package_TO_SOT_SMD:SOT-23
  "SOT-23": [["1", -0.9375, -0.95], ["2", -0.9375, 0.95], ["3", 0.9375, 0]],
  // Package_TO_SOT_SMD:SOT-223-3_TabPin2 (pads 1-3; the tab repeats pin 2)
  "SOT-223": [["1", -3.15, -2.3], ["2", -3.15, 0], ["3", -3.15, 2.3], ["4", 3.15, 0]],
};

/** Twice the signed area of the pads in pin order: positive = counter-clockwise. */
function turn(points: readonly { x: number; y: number }[]): number {
  return points.reduce((sum, a, i) => {
    const b = points[(i + 1) % points.length]!;
    return sum + a.x * b.y - b.x * a.y;
  }, 0);
}

describe("pin order seen from above (Y-up)", () => {
  for (const [name, pads] of Object.entries(PACKAGES)) {
    test(`${name}: counter-clockwise, pin 1 top left`, () => {
      const { preview, blockers } = convert(pads.map((p) => smd(p)).join(" "));
      expect(blockers).toEqual([]);
      const at = preview.pads.map((pad) => pad.centerMm);
      expect(turn(at)).toBeGreaterThan(0);
      expect(at[0]!.x).toBeLessThan(0);
      expect(at[0]!.y).toBe(Math.max(...at.map((p) => p.y)));
    });
  }

  test("positions mirror about the x axis, angles stay, raw stays in KiCad's frame", () => {
    const { preview, raw } = convert(
      `(pad "1" smd rect (at -1.5 -2 30) (size 1 0.5) (layers "F.Cu" "F.Mask" "F.Paste"))
       (fp_line (start -1 -3) (end 1 -3) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
       (fp_text reference "REF**" (at 0 -4 90) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))`,
    );
    expect(preview.pads[0]!.centerMm).toEqual({ x: -1.5, y: 2 });
    expect(preview.pads[0]!.rotationDeg).toBe(30);
    expect(preview.graphics[0]).toMatchObject({ a: { x: -1, y: 3 }, b: { x: 1, y: 3 }, strokeWidthMm: 0.12 });
    expect(preview.labels[0]).toMatchObject({ at: { x: 0, y: 4 }, rotationDeg: 90 });
    expect(raw.pads[0]!.position).toMatchObject({ x: -1.5, y: -2 });
    expect(preview.frame).toMatchObject({ frame: "openpcb-y-up", origin: "kicad-converted", transformVersion: 1 });
  });

  test("an arc keeps its bulge on the same side as KiCad draws it", () => {
    // In KiCad this arc bulges up (mid y = -1); up is +y here.
    const { preview } = convert(
      `${smd(["1", 0, 0])} (fp_arc (start -1 0) (mid 0 -1) (end 1 0) (stroke (width 0.1) (type solid)) (layer "F.SilkS"))`,
    );
    expect(preview.graphics[0]).toMatchObject({ kind: "arc3", mid: { x: 0, y: 1 } });
  });
});

describe("holes", () => {
  const TH = '(layers "*.Cu" "*.Mask")';

  test("a slot keeps both axes and is plated by default", () => {
    // USB-C shield tab, from Connector_USB (GCT USB4105).
    const { preview, raw, blockers } = convert(
      `(pad "S1" thru_hole oval (at -4.32 2.52) (size 1 2.1) (drill oval 0.6 1.7) ${TH})`,
    );
    expect(blockers).toEqual([]);
    expect(preview.pads[0]).toMatchObject({
      centerMm: { x: -4.32, y: -2.52 },
      drillDiameterMm: 0.6,
      drillSlotMm: { widthMm: 0.6, heightMm: 1.7 },
      layer: "*.Cu",
    });
    expect(preview.pads[0]!.plated).toBeUndefined();
    expect(raw.pads[0]!.drillSlot).toEqual({ width: 0.6, height: 1.7 });
  });

  test("a non-plated peg needs no number and is not plated", () => {
    const { preview, blockers } = convert(
      `(pad "" np_thru_hole circle (at 2.89 -1.45) (size 0.65 0.65) (drill 0.65) (layers "*.Cu" "*.Mask"))`,
    );
    expect(blockers).toEqual([]);
    expect(preview.pads[0]).toMatchObject({ number: "", plated: false, drillDiameterMm: 0.65 });
  });

  test("a drill offset turns with the pad", () => {
    // KF1 §2: copper centre = at + R(θ)·offset, the hole stays at `at`.
    const { preview } = convert(
      `(pad "1" thru_hole oval (at 1 2 90) (size 3 1.5) (drill 0.8 (offset 0.5 0)) ${TH})`,
    );
    const pad = preview.pads[0]!;
    // KiCad turns counter-clockwise on screen: +x offset at 90° points up.
    expect(pad.centerMm.x).toBeCloseTo(1, 9);
    expect(pad.centerMm.y).toBeCloseTo(-1.5, 9);
    const rotated = { x: -pad.drillOffsetMm!.y, y: pad.drillOffsetMm!.x };
    expect(pad.centerMm.x + rotated.x).toBeCloseTo(1, 9);
    expect(pad.centerMm.y + rotated.y).toBeCloseTo(-2, 9);
  });

  test("a through-hole pad without a drill size is refused by name", () => {
    const { blockers } = convert(`(pad "7" thru_hole circle (at 0 0) (size 1.6 1.6) ${TH})`);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toContain("7");
  });

  test("copper on both sides without a hole is on both sides", () => {
    const { preview } = convert(`(pad "1" smd rect (at 0 0) (size 2 2) (layers "F&B.Cu" "*.Mask"))`);
    expect(preview.pads[0]!.layer).toBe("*.Cu");
  });
});

describe("stencil openings", () => {
  test("paste-only pads become apertures, not copper", () => {
    const { preview } = convert(
      `(pad "9" smd rect (at 0 0) (size 3 3) (layers "F.Cu" "F.Mask"))
       (pad "" smd roundrect (at -0.7 -0.8) (size 1.2 1.1) (layers "F.Paste") (roundrect_rratio 0.2))`,
    );
    expect(preview.pads.map((pad) => pad.number)).toEqual(["9"]);
    expect(preview.pads[0]!.layers).toEqual(["F.Cu", "F.Mask"]);
    expect(preview.pasteApertures).toEqual([
      expect.objectContaining({ centerMm: { x: -0.7, y: 0.8 }, widthMm: 1.2, heightMm: 1.1, layer: "F.Paste" }),
    ]);
  });
});

describe("shapes that would be made wrong", () => {
  test("custom copper reaching past its anchor is refused", () => {
    const { blockers } = convert(
      `(pad "2" smd custom (at 0 0) (size 0.5 0.5) (layers "F.Cu" "F.Mask") (options (clearance outline) (anchor rect))
         (primitives (gr_poly (pts (xy -2 -2) (xy 2 -2) (xy 2 2)) (width 0) (fill yes))))`,
    );
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toContain("2");
  });

  test("a chamfer is imported with a warning", () => {
    const { preview, blockers } = convert(
      smd(["1", 0, 0], "(chamfer_ratio 0.3) (chamfer top_left)"),
    );
    expect(blockers).toEqual([]);
    expect(preview.warnings.some((w) => /1/.test(w.message))).toBe(true);
  });
});

describe("courtyard from the KiCad source", () => {
  // One-sided courtyard: y from -1 to 3 in KiCad, so -3 to 1 here.
  const source = footprint(
    `${smd(["1", -1, -0.5])} ${smd(["2", 1, 0.5])}
     (fp_rect (start -2 -1) (end 2 3) (stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd"))`,
  );
  const { preview, raw } = canonicalKicadFootprint(parseKicadFootprint(source));
  const extent = (placed: typeof preview, data: Record<string, unknown>) => {
    const part = placement("u1");
    part.footprint.preview = placed;
    const ys = placementCourtyardWorldMm(part, () => data)!.map((p) => p.y);
    return [Math.min(...ys), Math.max(...ys)];
  };
  const mirrored = {
    ...preview,
    pads: preview.pads.map((pad) => ({ ...pad, centerMm: { x: pad.centerMm.x, y: -pad.centerMm.y } })),
  };

  test("follows the placed footprint, whichever way round that is", () => {
    const row = { raw, provenance: { frame: preview.frame } };
    const [min, max] = extent(preview, row);
    expect(min).toBeCloseTo(-3, 6);
    expect(max).toBeCloseTo(1, 6);
    // A part placed before the library was converted.
    const [oldMin, oldMax] = extent(mirrored, row);
    expect(oldMin).toBeCloseTo(-1, 6);
    expect(oldMax).toBeCloseTo(3, 6);
  });
});

describe("classifyFootprintData", () => {
  const rows = (pads: P[]) => {
    const parsed = parseKicadFootprint(footprint(pads.map((p) => smd(p)).join(" ")));
    const { preview, raw } = canonicalKicadFootprint(parsed);
    const verbatim = {
      ...preview,
      frame: undefined,
      pads: preview.pads.map((pad) => ({ ...pad, centerMm: { x: pad.centerMm.x, y: -pad.centerMm.y } })),
    };
    return { preview, raw, verbatim };
  };
  const kicad = { source: "kicad-derived", sourceFormat: "kicad_mod" };
  const { preview, raw, verbatim } = rows(PACKAGES["SOT-23"]!);

  test.each([
    ["converted with a stamp", { provenance: { ...kicad, frame: preview.frame }, normalized: { preview }, raw }, "kicad-converted"],
    ["converted without a stamp", { provenance: kicad, normalized: { preview }, raw }, "kicad-converted"],
    ["mirrored", { provenance: kicad, normalized: { preview: verbatim }, raw }, "legacy-kicad-ydown"],
    ["mirrored under a false stamp", { provenance: { ...kicad, frame: preview.frame }, normalized: { preview: verbatim }, raw }, "legacy-kicad-ydown"],
    ["no source to compare", { provenance: kicad, normalized: { preview }, raw: null }, "ambiguous"],
    ["unknown stamp version", { provenance: { ...kicad, frame: { ...preview.frame!, transformVersion: 99 } }, normalized: { preview }, raw }, "ambiguous"],
    ["drawn here", { provenance: { sourceFormat: "openpcb-editor", sourceHash: "drawn:1" }, normalized: { preview } }, "authored"],
    ["authored stamp on KiCad data", { provenance: { ...kicad, frame: { ...preview.frame!, origin: "authored", transformVersion: 0 } }, normalized: { preview: verbatim }, raw }, "legacy-kicad-ydown"],
    ["placeholder", { provenance: { sourceFormat: "placeholder" } }, "placeholder"],
    ["no provenance", { normalized: { preview } }, null],
  ] as const)("%s", (_name, data, expected) => {
    expect(classifyFootprintData(data as never).frameClass).toBe(expected);
  });
});
