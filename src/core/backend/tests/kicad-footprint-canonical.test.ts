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
import { rawPolyPoints } from "../../../shared/pcb-geometry/raw-graphics";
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

describe("polygons with curved edges", () => {
  const POLY = (layer: string) =>
    `(fp_poly (pts (xy -2 0) (arc (start -2 -1) (mid 0 -3) (end 2 -1)) (xy 2 0))
      (stroke (width 0.1) (type solid)) (fill solid) (layer "${layer}"))`;

  test("the curve is drawn, bulging the way KiCad draws it", () => {
    const [shape] = convert(`${smd(["1", 0, 0])} ${POLY("F.SilkS")}`).preview.graphics;
    if (shape?.kind !== "polyline") throw new Error("expected a polygon");
    expect(Math.max(...shape.points.map((p) => p.y))).toBeCloseTo(3, 6);
    expect(Math.min(...shape.points.map((p) => p.y))).toBe(0);
    // Circle about K (0, −1), radius 2: every chord vertex lies on it.
    for (const p of shape.points.slice(1, -1)) expect(Math.hypot(p.x, p.y - 1)).toBeCloseTo(2, 6);
  });

  test("the stored source gives a courtyard the same curve", () => {
    const pts = rawPolyPoints(
      parseKicadFootprint(`(footprint "T" (layer "F.Cu") ${POLY("F.CrtYd")})`).graphics[0]!.data,
    );
    expect(Math.min(...pts.map((p) => p.y))).toBeCloseTo(-3, 6);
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
    const { blockers, preview } = convert(
      `(pad "2" smd custom (at 0 0) (size 0.5 0.5) (layers "F.Cu" "F.Mask") (options (clearance outline) (anchor rect))
         (primitives (gr_poly (pts (xy -2 -2) (xy 2 -2) (xy 2 2)) (width 0) (fill yes))))`,
    );
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toContain("2");
    // A stored footprint is converted all the same; the export reads this.
    expect(preview.warnings).toContainEqual({
      code: "footprint_pad_shape_degraded",
      message: "Pad 2 shape 'custom' rendered as rect",
    });
  });

  test("custom copper that lies on its anchor is complete", () => {
    const { blockers, preview } = convert(
      `(pad "2" smd custom (at 0 0) (size 2 2) (layers "F.Cu" "F.Mask") (options (clearance outline) (anchor rect))
         (primitives (gr_poly (pts (xy -1 -1) (xy 1 -1) (xy 1 1)) (width 0) (fill yes))))`,
    );
    expect(blockers).toEqual([]);
    expect(preview.warnings).toEqual([]);
  });

  test("a round anchor is complete only for copper inside the disc", () => {
    const custom = (primitive: string) =>
      convert(
        `(pad "2" smd custom (at 0 0) (size 2 2) (layers "F.Cu" "F.Mask") (options (clearance outline) (anchor circle)) (primitives ${primitive}))`,
      ).blockers;
    // The corner of a 1.8 mm square is 1.27 mm from the centre, the disc ends at 1 mm.
    expect(custom("(gr_rect (start -0.9 -0.9) (end 0.9 0.9) (width 0) (fill yes))")).toHaveLength(1);
    // Both given corners are 0.92 mm from the centre, one of the others 1.27 mm.
    expect(custom("(gr_rect (start -0.9 -0.2) (end 0.2 0.9) (width 0) (fill yes))")).toHaveLength(1);
    expect(custom("(gr_rect (start -0.7 -0.7) (end 0.7 0.7) (width 0) (fill yes))")).toEqual([]);
    expect(custom("(gr_circle (center 0 0) (end 0.9 0) (width 0.2) (fill yes))")).toEqual([]);
  });

  // A 2 x 1 mm pad whose extra copper is `primitives`.
  const custom = (primitives: string, anchor = "rect", layers = '"F.Cu" "F.Mask"') =>
    convert(
      `(pad "3" smd custom (at 0 0) (size 2 1) (layers ${layers}) (options (clearance outline) (anchor ${anchor}))
         (primitives ${primitives}))`,
    );
  const poly = (pts: string, width = 0) => `(gr_poly (pts ${pts}) (width ${width}) (fill yes))`;
  const arc = (y: number) => `(start -0.5 0) (mid 0 ${y}) (end 0.5 0)`;
  const curve = (y: number) => `(gr_curve (pts (xy -0.9 0) (xy -0.9 ${y}) (xy 0.9 ${y}) (xy 0.9 0)) (width 0))`;

  test.each([
    ["polygon", poly("(xy -1 -0.5) (xy 1 -0.5) (xy 1 0.5)"), poly("(xy -1 -0.5) (xy 1 -0.5) (xy 1 0.51)")],
    ["outline width", poly("(xy -0.9 -0.4) (xy 0.9 -0.4) (xy 0.9 0.4)", 0.2), poly("(xy -0.9 -0.4) (xy 0.9 -0.4) (xy 0.9 0.4)", 0.22)],
    ["circle", "(gr_circle (center 0.5 0) (end 1 0) (width 0))", "(gr_circle (center 0.51 0) (end 1.01 0) (width 0))"],
    ["line", "(gr_line (start -0.9 0) (end 0.9 0) (width 0.2))", "(gr_line (start -0.9 0) (end 0.91 0) (width 0.2))"],
    ["rectangle", "(gr_rect (start -1 -0.5) (end 1 0.5) (width 0))", "(gr_rect (start -1 -0.5) (end 1.1 0.5) (width 0))"],
    // The end points stay inside; only the bulge reaches out.
    ["arc", `(gr_arc ${arc(0.4)} (width 0.2))`, `(gr_arc ${arc(0.45)} (width 0.2))`],
    ["arc in a polygon", poly(`(arc ${arc(0.5)})`), poly(`(arc ${arc(0.55)})`)],
    // The control points are outside; the curve peaks at 3/4 of their height.
    ["curve", curve(0.66), curve(0.68)],
  ])("custom copper as %s: inside is imported, outside is refused", (_name, inside, outside) => {
    expect(custom(inside).blockers).toEqual([]);
    expect(custom(outside).blockers).toEqual([
      "pad 3 has a custom copper shape, and the part outside its basic shape would be lost",
    ]);
  });

  test("a round anchor is a disc, not its bounding box", () => {
    const corner = poly("(xy 0 0) (xy 0.8 0) (xy 0.8 0.8)");
    expect(custom(corner, "circle").blockers).toHaveLength(1);
    expect(custom(poly("(xy 0 0) (xy 0.7 0) (xy 0.7 0.7)"), "circle").blockers).toEqual([]);
  });

  test("KiCad's pad number box and spoke template are not copper", () => {
    expect(custom("(gr_bbox (start -3 -3) (end 3 3)) (gr_vector (start 0 0) (end 4 0) (width 0.2))").blockers).toEqual([]);
  });

  test("a custom shape that can't be read is refused", () => {
    expect(custom("(gr_blob (at 0 0))").blockers).toHaveLength(1);
    expect(custom("(gr_circle (center 0 0) (width 0))").blockers).toHaveLength(1);
  });

  test("a custom stencil opening has no copper to lose", () => {
    // QFN-32-1EP thermal pad: KiCad splits the paste into custom "F.Paste" pads.
    const { blockers, preview } = custom(poly("(xy 0 0) (xy 3 0) (xy 3 3)"), "circle", '"F.Paste"');
    expect(blockers).toEqual([]);
    expect(preview.warnings.map((w) => w.code)).toContain("footprint_stencil_shape_simplified");
  });

  test.each([
    // NetTie-2_SMD_Pad0.5mm: the polygon is the tie itself.
    ["fp_poly", '(fp_poly (pts (xy -0.5 -0.25) (xy 0.5 -0.25) (xy 0.5 0.25)) (stroke (width 0)) (fill yes) (layer "F.Cu"))'],
    ["fp_line", '(fp_line (start 0 0) (end 5 0) (stroke (width 0.3) (type solid)) (layer "B.Cu"))'],
    ["fp_curve", '(fp_curve (pts (xy 0 0) (xy 1 1) (xy 2 1) (xy 3 0)) (stroke (width 0.3) (type solid)) (layer "F.Cu"))'],
    ["zone", '(zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (polygon (pts (xy 0 0) (xy 5 0) (xy 5 5))))'],
  ])("a copper %s is refused by layer", (_tag, drawing) => {
    const { blockers } = convert(`${smd(["1", 0, 0])} ${drawing}`);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toContain("drawings on a copper layer");
    expect(blockers[0]).toMatch(/\([FB]\.Cu/);
  });

  test("a rule area, a hidden text and a silkscreen drawing are not copper", () => {
    const { blockers, preview } = convert(
      `${smd(["1", 0, 0])}
       (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (keepout (tracks not_allowed)) (polygon (pts (xy 0 0) (xy 5 0) (xy 5 5))))
       (property "Reference" "U" (at 0 0 0) (layer "F.Cu") (hide yes) (effects (font (size 1 1))))
       (fp_line (start 0 0) (end 5 0) (stroke (width 0.3) (type solid)) (layer "F.SilkS"))`,
    );
    expect(blockers).toEqual([]);
    expect(preview.warnings.map((w) => w.code)).not.toContain("footprint_copper_text_unsupported");
    // Not copper, but an antenna's keep-out must not get lost without a word.
    expect(preview.warnings.map((w) => w.code)).toContain("footprint_keepout_unsupported");
  });

  test("pad openings inherit local margins per field and occurrence", () => {
    const { preview } = convert(`(solder_mask_margin 0.02) (solder_paste_margin -0.01) (solder_paste_ratio -0.1)
      (pad "1" smd rect (at 0 0) (size 1 2) (layers "F.Cu" "F.Mask" "F.Paste") (solder_mask_margin 0.03))
      (pad "1" smd rect (at 2 0) (size 1 2) (layers "F.Cu" "F.Mask" "F.Paste") (solder_paste_margin_ratio -0.15))`);
    expect(preview.pads[0]).toMatchObject({ solderMaskExpansionMm: 0.03, solderPasteExpansionMm: -0.01, solderPasteRatio: -0.1 });
    expect(preview.pads[1]).toMatchObject({ solderMaskExpansionMm: 0.02, solderPasteExpansionMm: -0.01, solderPasteRatio: -0.15 });
  });

  test("distances of the pad or of the whole footprint that are not imported are named", () => {
    const codes = (body: string) => convert(body).preview.warnings.map((w) => w.code);
    const own = '(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (clearance 0.6))';
    expect(codes(own)).toEqual(["footprint_pad_clearance_unsupported"]);
    expect(codes(`${smd(["1", 0, 0])} (clearance 0.6) (solder_mask_margin 0.1)`)).toEqual([
      "footprint_pad_clearance_unsupported",
    ]);
    expect(codes(`${smd(["1", 0, 0])} (clearance 0)`)).toEqual([]);
  });

  test("a mask opening around a hole and solder paste over one are named", () => {
    const hole = (kind: string, size: number, layers: string) =>
      convert(`(pad "1" ${kind} circle (at 0 0) (size ${size} ${size}) (drill 3) (layers ${layers}))`)
        .preview.warnings.map((w) => w.code);
    expect(hole("np_thru_hole", 6, '"*.Mask"')).toEqual(["footprint_hole_mask_opening_unsupported"]);
    expect(hole("np_thru_hole", 3, '"*.Mask"')).toEqual([]);
    expect(hole("thru_hole", 6, '"*.Cu" "*.Mask" "F.Paste"')).toEqual(["footprint_hole_paste_unsupported"]);
    expect(hole("thru_hole", 6, '"*.Cu" "*.Mask"')).toEqual([]);
  });

  test("openings drawn in the mask or the stencil are named", () => {
    const drawn = (layer: string) =>
      convert(`(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu"))
        (fp_poly (pts (xy 0 0) (xy 1 0) (xy 1 1)) (stroke (width 0) (type solid)) (fill solid) (layer "${layer}"))`)
        .preview.warnings.map((w) => w.message);
    expect(drawn("F.Mask")).toEqual([
      "Openings drawn in the solder mask or the stencil are not imported; a pad that has no other opening stays covered (F.Mask)",
    ]);
    expect(drawn("F.SilkS")).toEqual([]);
  });

  test("how copper areas join a pad, and drawings the parser cannot read, are named", () => {
    const messages = (body: string) => convert(body).preview.warnings.map((w) => w.message);
    // Zero means "do not connect this pad", which matters as much as "solid".
    expect(messages(`${smd(["1", 0, 0])} (zone_connect 0)`)).toEqual([
      "The pad's own way to join a copper area (solid, thermal or none) is not imported (pad 1)",
    ]);
    const curve = (layer: string) =>
      `(fp_curve (pts (xy 0 0) (xy 1 0) (xy 1 1) (xy 2 1)) (stroke (width 0.1) (type solid)) (layer "${layer}"))`;
    expect(messages(`${smd(["1", 0, 0])} ${curve("F.SilkS")}`)).toContain(
      "Curves and text boxes are not imported (F.SilkS)",
    );
    expect(convert(`${smd(["1", 0, 0])} ${curve("F.Cu")}`).blockers).toHaveLength(1);
  });

  test("visible text on copper is left out with a warning", () => {
    const { blockers, preview } = convert(
      `${smd(["1", 0, 0])} (fp_text user "+" (at 0 0) (layer "F.Cu") (effects (font (size 1 1))))`,
    );
    expect(blockers).toEqual([]);
    expect(preview.warnings.map((w) => w.message)).toContain("Text on a copper layer is not imported (F.Cu)");
  });

  test("pads without their source text are refused", () => {
    const parsed = parseKicadFootprint(footprint(smd(["1", 0, 0])));
    expect(canonicalKicadFootprint({ ...parsed, rawSource: "" }).blockers).toEqual(["the details of its pads can't be read"]);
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
  // The legacy importer discarded courtyard graphics. Recover them from the
  // raw library row in the frame of the pads actually placed on the board.
  const withoutCourtyard = { ...preview, graphics: [] };
  const mirrored = {
    ...withoutCourtyard,
    pads: preview.pads.map((pad) => ({ ...pad, centerMm: { x: pad.centerMm.x, y: -pad.centerMm.y } })),
  };

  test("follows the placed footprint, whichever way round that is", () => {
    const row = { raw, provenance: { frame: preview.frame } };
    // New previews carry their own courtyard even without a library lookup.
    expect(preview.graphics.some((g) => g.layer === "F.CrtYd")).toBe(true);
    expect(extent(preview, {})).toEqual([-3, 1]);
    const [min, max] = extent(withoutCourtyard, row);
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
