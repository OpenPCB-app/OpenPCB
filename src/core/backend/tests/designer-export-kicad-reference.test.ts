/**
 * Our Gerber and drill files against the ones KiCad 8.0.4 made of the same
 * board. The reference is `grbr.zip` inside the tracked USB-to-UART project,
 * so nothing here is computed by OpenPCB on both sides: an import or an export
 * that moves, mirrors, drops or reconnects something fails.
 *
 * OpenPCB puts the board at another origin, so every part below compares
 * positions after its OWN shift; the last test compares the shifts. One wrong
 * file therefore fails its own test and that one, not all of them.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { unzipSync } from "fflate";
import type { GerberArtifactKind, GerberExportResult } from "../../../sdks";
import { bootDesignerRuntime } from "./helpers/designer-runtime";
import { parseExcellon, type ExcellonHit } from "./helpers/excellon-parse";
import { parseGerber, parsePadFlashes, type PadFlash } from "./helpers/gerber-parse";

const ARCHIVE = "KiCad_Example_Project_USBtoUART.zip";
const KICAD_PREFIX = "grbr/USB to UART converter-";

/** KiCad writes Gerber to 1 nm and these drill files to 0.0001 inch. */
const GERBER_TOLERANCE_MM = 1e-3;
const DRILL_TOLERANCE_MM = 25.4e-4 / 2 + 1e-3;

type Point = { x: number; y: number };
type Side = "ours" | "kicad";

const files = {
  ours: new Map<GerberArtifactKind, string>(),
  kicad: new Map<GerberArtifactKind, string>(),
};

beforeAll(async () => {
  const bytes = new Uint8Array(
    await readFile(path.resolve(import.meta.dir, "../../../../data", ARCHIVE)),
  );
  const project = unzipSync(bytes);
  const inner = Object.keys(project).find((name) => name.endsWith("/grbr.zip") && !name.includes("__MACOSX"));
  const reference = unzipSync(project[inner!]!);
  for (const [kind, suffix] of [
    ["gerber.top_copper", "F_Cu.gbr"],
    ["gerber.bottom_copper", "B_Cu.gbr"],
    ["gerber.edge_cuts", "Edge_Cuts.gbr"],
    ["excellon.drills_pth", "PTH.drl"],
    ["excellon.drills_npth", "NPTH.drl"],
  ] as const) {
    files.kicad.set(kind, new TextDecoder().decode(reference[KICAD_PREFIX + suffix]!));
  }

  const { sdk, server } = await bootDesignerRuntime("kicad-reference");
  const { designId } = await sdk.commitKicadProject({ archiveFileName: ARCHIVE, archiveBytes: bytes });
  const response = await server.fetch(
    new Request(`http://localhost/api/modules/designer/designs/${designId}/exports/gerber`, { method: "POST" }),
  );
  if (response.status !== 200) throw new Error(await response.text());
  const { data } = (await response.json()) as { data: { bundle: GerberExportResult } };
  for (const { kind, text } of data.bundle.artifacts) files.ours.set(kind, text);
}, 60_000);

/** The shift from KiCad's frame to ours, from the lower left corner of a set. */
function shiftOf(ours: readonly Point[], kicad: readonly Point[]): Point {
  const low = (points: readonly Point[], axis: "x" | "y") => Math.min(...points.map((p) => p[axis]));
  return { x: low(ours, "x") - low(kicad, "x"), y: low(ours, "y") - low(kicad, "y") };
}

const shifted = (p: Point, by: Point): Point => ({ x: p.x + by.x, y: p.y + by.y });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const show = (p: Point) => `${p.x.toFixed(3)},${p.y.toFixed(3)}`;

/** Pairs every reference item with one of ours; returns what is left on each side. */
function unmatched<T>(ours: readonly T[], kicad: readonly T[], same: (a: T, b: T) => boolean) {
  const left = [...ours];
  const missing = kicad.filter((wanted) => {
    const at = left.findIndex((candidate) => same(candidate, wanted));
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  });
  return { missing, extra: left };
}

const COPPER = ["gerber.top_copper", "gerber.bottom_copper"] as const;
const pads = (side: Side, kind: (typeof COPPER)[number]) => parsePadFlashes(files[side].get(kind)!);
const at = (flash: PadFlash): Point => ({ x: flash.xMm, y: flash.yMm });
const allPads = (side: Side) => COPPER.flatMap((kind) => pads(side, kind));
const padShift = () => shiftOf(allPads("ours").map(at), allPads("kicad").map(at));

interface Drill extends ExcellonHit {
  plated: boolean;
}
const drills = (side: Side): Drill[] =>
  (["excellon.drills_pth", "excellon.drills_npth"] as const).flatMap((kind) =>
    parseExcellon(files[side].get(kind)!).map((hit) => ({ ...hit, plated: kind === "excellon.drills_pth" })),
  );
const drillPoints = (hits: readonly Drill[]) => hits.flatMap(({ aMm, bMm }) => (bMm ? [aMm, bMm] : [aMm]));
const drillShift = () => shiftOf(drillPoints(drills("ours")), drillPoints(drills("kicad")));

interface Edge {
  ends: [Point, Point];
  /** Centre of an arc; null for a line. */
  centre: Point | null;
}
function edges(side: Side): Edge[] {
  const text = files[side].get("gerber.edge_cuts")!.replace(/\r?\n/g, "\r\n");
  const point = (p: { xMm: number; yMm: number }): Point => ({ x: p.xMm, y: p.yMm });
  const out: Edge[] = [];
  for (const { points } of parseGerber(text, { strict: true }).strokes) {
    points.slice(1).forEach((to, i) => {
      const centre = to.arc ? point(to.arc.c) : null;
      const before = i > 0 ? out.at(-1) : undefined;
      // One arc of the reference is two arcs about one centre in ours.
      if (centre && before?.centre && distance(centre, before.centre) <= GERBER_TOLERANCE_MM)
        before.ends[1] = point(to);
      else out.push({ ends: [point(points[i]!), point(to)], centre });
    });
  }
  return out;
}
const outlineShift = () =>
  shiftOf(edges("ours").flatMap((edge) => edge.ends), edges("kicad").flatMap((edge) => edge.ends));

describe("USB-to-UART board, OpenPCB against KiCad", () => {
  test.each([...COPPER])("%s: every pad sits where KiCad puts it", (kind) => {
    const by = padShift();
    const kicad = pads("kicad", kind);
    expect(kicad.length).toBeGreaterThan(5);
    const { missing, extra } = unmatched(
      pads("ours", kind),
      kicad,
      (a, b) => a.pin === b.pin && distance(at(a), shifted(at(b), by)) <= GERBER_TOLERANCE_MM,
    );
    const label = (flash: PadFlash) => `${flash.pin} at ${show(at(flash))}`;
    expect({ missing: missing.map(label), extra: extra.map(label) }).toEqual({ missing: [], extra: [] });
  });

  test("the same pins are connected, whatever the nets are called", () => {
    const partition = (side: Side) => {
      const byNet = new Map<string, Set<string>>();
      for (const { pin, net } of allPads(side)) {
        if (net !== null) byNet.set(net, (byNet.get(net) ?? new Set()).add(pin));
      }
      return [...byNet.values()]
        .filter((pins) => pins.size > 1)
        .map((pins) => [...pins].sort().join(" "))
        .sort();
    };
    expect(partition("kicad").length).toBeGreaterThan(5);
    expect(partition("ours")).toEqual(partition("kicad"));
  });

  test("every hole has KiCad's place, size, slot length and plating", () => {
    const by = drillShift();
    const near = (a: Point, b: Point) => distance(a, shifted(b, by)) <= 2 * DRILL_TOLERANCE_MM;
    const { missing, extra } = unmatched(drills("ours"), drills("kicad"), (a, b) => {
      if (a.plated !== b.plated || Math.abs(a.diameterMm - b.diameterMm) > 2 * DRILL_TOLERANCE_MM) return false;
      if (!a.bMm || !b.bMm) return !a.bMm && !b.bMm && near(a.aMm, b.aMm);
      return (near(a.aMm, b.aMm) && near(a.bMm, b.bMm)) || (near(a.aMm, b.bMm) && near(a.bMm, b.aMm));
    });
    const label = (hit: Drill) =>
      `${hit.plated ? "PTH" : "NPTH"} ${hit.diameterMm.toFixed(3)} at ${show(hit.aMm)}${hit.bMm ? ` to ${show(hit.bMm)}` : ""}`;
    expect({ missing: missing.map(label), extra: extra.map(label) }).toEqual({ missing: [], extra: [] });
  });

  test("the board outline has KiCad's lines and arcs", () => {
    const by = outlineShift();
    const near = (a: Point, b: Point) => distance(a, shifted(b, by)) <= GERBER_TOLERANCE_MM;
    const { missing, extra } = unmatched(
      edges("ours"),
      edges("kicad"),
      (a, b) =>
        (a.centre && b.centre ? near(a.centre, b.centre) : a.centre === b.centre) &&
        ((near(a.ends[0], b.ends[0]) && near(a.ends[1], b.ends[1])) ||
          (near(a.ends[0], b.ends[1]) && near(a.ends[1], b.ends[0]))),
    );
    const label = ({ ends, centre }: Edge) => `${centre ? "arc" : "line"} ${ends.map(show).join(" to ")}`;
    expect({ missing: missing.map(label), extra: extra.map(label) }).toEqual({ missing: [], extra: [] });
  });

  test("copper, holes and outline are in register", () => {
    const outline = outlineShift();
    expect(distance(padShift(), outline)).toBeLessThanOrEqual(GERBER_TOLERANCE_MM);
    expect(distance(drillShift(), outline)).toBeLessThanOrEqual(2 * DRILL_TOLERANCE_MM);
  });
});
