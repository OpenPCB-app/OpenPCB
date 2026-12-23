/**
 * Stencil and mask openings of KiCad footprints (LIB-09): only pads that list
 * `*.Paste` / `*.Mask` get one, and a thermal pad gets its paste windows.
 */
import { describe, expect, test } from "bun:test";
import { parseKicadFootprint } from "@openpcb/kicad-parsers";
import type { DesignerPcbProjection, PcbPlacedPart } from "../../../sdks/designer";
import { buildGerberLayer } from "../../../modules/designer/backend/export/gerber/writer";
import { canonicalKicadFootprint } from "../../../modules/library/backend/import/kicad-footprint-canonical";
import { placement as placed, projection } from "./helpers/drc-fixtures";

// Package_DFN_QFN:QFN-32-1EP_5x5mm: the exposed pad has no paste of its own.
const WINDOWS = [-1.15, 0, 1.15].flatMap((x) => [-1.15, 0, 1.15].map((y) => [x, y] as const));
const QFN = `(footprint "QFN" (version 20240108) (generator "pcbnew") (layer "F.Cu") (attr smd)
  (pad "1" smd roundrect (at -2.45 -1.75) (size 0.875 0.25) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
  ${WINDOWS.map(([x, y]) => `(pad "" smd roundrect (at ${x} ${y}) (size 0.93 0.93) (layers "F.Paste") (roundrect_rratio 0.25))`).join("\n")}
  (pad "33" smd rect (at 0 0) (size 3.45 3.45) (layers "F.Cu" "F.Mask"))
  (pad "34" smd rect (at 4 1) (size 1 1) (layers "F.Cu")))`;

function board(part: Partial<Pick<PcbPlacedPart, "layer" | "rotationDeg">>): DesignerPcbProjection {
  const { preview } = canonicalKicadFootprint(parseKicadFootprint(QFN));
  const placement = placed("u1", { positionMm: { x: 10, y: 20 }, ...part });
  placement.footprint.preview = preview;
  return projection({ placements: [placement] });
}

/** Flash centres in mm with their aperture definition. */
function flashes(gerber: string) {
  const apertures = new Map<string, string>();
  const out: Array<{ x: number; y: number; aperture: string }> = [];
  let current = "";
  for (const line of gerber.split(/\r?\n/)) {
    const definition = /^%ADD(\d+)(.+)\*%$/.exec(line);
    if (definition) apertures.set(definition[1]!, definition[2]!);
    const select = /^D(\d+)\*$/.exec(line);
    if (select && Number(select[1]) >= 10) current = select[1]!;
    const flash = /^X(-?\d+)Y(-?\d+)D03\*$/.exec(line);
    if (flash)
      out.push({ x: Number(flash[1]) / 1e6, y: Number(flash[2]) / 1e6, aperture: apertures.get(current)! });
  }
  return out;
}

describe("KiCad paste and mask layers", () => {
  test("the thermal pad gets its nine windows and no full opening", () => {
    const paste = flashes(buildGerberLayer(board({}), "paste.top", []));
    expect(paste).toHaveLength(1 + WINDOWS.length);
    const at = paste.map((f) => `${f.x.toFixed(2)},${f.y.toFixed(2)}`);
    for (const [x, y] of WINDOWS)
      expect(at).toContain(`${(10 + x).toFixed(2)},${(20 - y).toFixed(2)}`);
    expect(paste.some((f) => f.aperture.includes("3.45"))).toBe(false);
    expect(flashes(buildGerberLayer(board({}), "paste.bottom", []))).toEqual([]);
  });

  test("a part on the back has them on the back, mirrored and rotated with it", () => {
    const back = board({ layer: "B.Cu", rotationDeg: 90 });
    expect(flashes(buildGerberLayer(back, "paste.top", []))).toEqual([]);
    const paste = flashes(buildGerberLayer(back, "paste.bottom", []));
    expect(paste).toHaveLength(1 + WINDOWS.length);
    // Pad 1, canonical (-2.45, 1.75) → mirrored (2.45, 1.75) → turned 90° (-1.75, 2.45).
    expect(paste.some((f) => Math.abs(f.x - 8.25) < 1e-6 && Math.abs(f.y - 22.45) < 1e-6)).toBe(true);
  });

  test("copper without a mask layer stays covered", () => {
    const mask = flashes(buildGerberLayer(board({}), "mask.top", []));
    expect(mask).toHaveLength(2);
    expect(mask.some((f) => Math.abs(f.x - 14) < 1e-6)).toBe(false);
    expect(flashes(buildGerberLayer(board({}), "copper.top", [])).length).toBe(3);
  });
});
