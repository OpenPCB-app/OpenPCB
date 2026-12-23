/**
 * The imported board must match the `.kicad_pcb` pad for pad: position, copper
 * side, orientation and net. The KiCad side is read by `kicad-pad-oracle.ts`,
 * which shares no code with the importer.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { DesignerSDK, PcbPlacedPart } from "../../../sdks";
import { packZip } from "../../../modules/designer/backend/export/zip";
import {
  readBoardFootprintNodes,
  selectImportFrame,
} from "../../../modules/designer/backend/import/kicad-project/ingest-library";
import { KICAD_CANONICAL_FRAME_V1 } from "../../../modules/designer/backend/import/kicad-project/kicad-frame";
import { checkImportedPads } from "../../../modules/designer/backend/import/kicad-project/verify-pads";
import { commandLog } from "../../../modules/designer/backend/schema";
import { extractZipEntries } from "../../../modules/library/backend/import/archive/extract-zip";
import { parseKicadPcb } from "../../../modules/library/backend/infrastructure/parsers/kicad/kicad-pcb-parser";
import {
  padWorldPositionMm,
  placementPads,
} from "../../../shared/pcb-geometry/pad-geometry";
import { getSharedDb, resetSharedSqliteForTesting } from "../db/sqlite-client";
import { bootDesignerRuntime } from "./helpers/designer-runtime";
import {
  type Node,
  nodes,
  type OracleFootprint,
  type OraclePad,
  partition,
  type Pt,
  readFootprints,
  readSexpr,
  values,
  yUp,
} from "./helpers/kicad-pad-oracle";

type PcbProjection = NonNullable<
  Awaited<ReturnType<DesignerSDK["getPcbProjection"]>>
>;

const MICRON_MM = 0.001;

let previousDbPath: string | undefined;
beforeEach(() => {
  previousDbPath = process.env.OPENPCB_DB_PATH;
});
afterEach(async () => {
  const file = process.env.OPENPCB_DB_PATH;
  resetSharedSqliteForTesting();
  if (file && file !== previousDbPath)
    for (const suffix of ["", "-wal", "-shm"])
      await rm(file + suffix, { force: true });
  if (previousDbPath === undefined) delete process.env.OPENPCB_DB_PATH;
  else process.env.OPENPCB_DB_PATH = previousDbPath;
});

interface PadComparison {
  matched: number;
  missing: string[];
  moved: string[];
  wrong: string[];
  extra: string[];
  kicadNets: string[];
  importedNets: string[];
}

const norm = (deg: number, period: number): number =>
  Math.round(((((deg % period) + period) % period) + Number.EPSILON) * 1e6) / 1e6 %
  period;

/** Pads of one number are paired with the nearest one, so a swap shows as moved. */
function comparePads(
  footprints: OracleFootprint[],
  pcb: PcbProjection,
): PadComparison {
  const out: PadComparison = {
    matched: 0, missing: [], moved: [], wrong: [], extra: [],
    kicadNets: [], importedNets: [],
  };
  const kicad: Array<[string, string | null]> = [];
  const imported: Array<[string, string | null]> = [];
  for (const fp of footprints) {
    const placement = pcb.placements.find((p) => p.reference === fp.reference);
    const free = placement ? [...placementPads(placement)] : [];
    for (const pad of fp.pads) {
      const near = (p: (typeof free)[number]): number => {
        const at = padWorldPositionMm(placement!, p);
        return Math.hypot(at.x - pad.at.x, at.y - pad.at.y);
      };
      const best = free
        .filter((p) => p.number === pad.number)
        .sort((a, b) => near(a) - near(b))[0];
      if (!best) {
        out.missing.push(pad.key);
        continue;
      }
      if (near(best) > MICRON_MM) out.moved.push(pad.key);
      else out.matched += 1;
      free.splice(free.indexOf(best), 1);
      if (padDifference(pad, best, placement!)) out.wrong.push(pad.key);
      kicad.push([pad.key, pad.net]);
      imported.push([
        pad.key,
        pcb.padNets?.[`${placement!.id}|${best.number}`] ?? null,
      ]);
    }
    out.extra.push(...free.map((p) => `${fp.reference}|${p.number}`));
  }
  out.kicadNets = partition(kicad);
  out.importedNets = partition(imported);
  return out;
}

/** Side, size and orientation of one pad; half a turn is the same rectangle. */
function padDifference(
  pad: OraclePad,
  actual: ReturnType<typeof placementPads>[number],
  placement: PcbPlacedPart,
): boolean {
  const angle = placement.mirrored
    ? placement.rotationDeg - actual.rotationDeg
    : placement.rotationDeg + actual.rotationDeg;
  if (pad.shape !== "circle" && norm(angle - pad.angleDeg, 180) !== 0) return true;
  if (actual.widthMm !== pad.size[0] || actual.heightMm !== pad.size[1]) return true;
  if (pad.drilled) return !(actual.drillDiameterMm! > 0);
  const flipped = placement.layer === "B.Cu";
  const layer = pad.layers.find((l) => l.endsWith(".Cu"));
  return (actual.layer === "F.Cu") !== (layer === (flipped ? "B.Cu" : "F.Cu"));
}

const CLEAN = { missing: [], moved: [], wrong: [], extra: [] };

function padWarnings(warnings: ReadonlyArray<{ code: string; message: string }>) {
  return warnings.filter((w) => w.code === "pcb_pads_mismatch");
}

describe("KiCad project import, USB-to-UART board", () => {
  test("every pad, net, track, via and edge matches the .kicad_pcb", async () => {
    const zip = new Uint8Array(
      await readFile(
        path.resolve(
          import.meta.dir,
          "../../../../data/KiCad_Example_Project_USBtoUART.zip",
        ),
      ),
    );
    const source = extractZipEntries(zip).find(
      (e) => e.extension === ".kicad_pcb" && !e.path.startsWith("__MACOSX/"),
    )!;
    const board = readSexpr(new TextDecoder().decode(source.bytes));
    const footprints = readFootprints(board);
    const { sdk } = await bootDesignerRuntime("kicad-pads-real");
    const result = await sdk.commitKicadProject({
      archiveFileName: "usb-uart.zip",
      archiveBytes: zip,
    });
    const pcb = (await sdk.getPcbProjection(result.designId))!;

    // The fixture holds a part at every right angle, J1 with its pegs included.
    expect(new Set(footprints.map((f) => norm(f.angleDeg, 360)))).toEqual(
      new Set([0, 90, 180, 270]),
    );
    expect(pcb.placements.map((p) => p.reference).sort()).toEqual(
      footprints.map((f) => f.reference).sort(),
    );
    const compared = comparePads(footprints, pcb);
    expect(compared).toMatchObject(CLEAN);
    const padCount = footprints.reduce((n, f) => n + f.pads.length, 0);
    expect(compared.matched).toBe(padCount);
    expect(padCount).toBeGreaterThan(80);
    expect(compared.kicadNets.length).toBeGreaterThan(10);
    expect(compared.importedNets).toEqual(compared.kicadNets);
    expect(padWarnings(result.warnings)).toEqual([]);
    expect(
      result.warnings.filter((w) => w.code === "component_unresolved"),
    ).toEqual([]);

    const line = (a: Pt, b: Pt): string =>
      [a, b].map((p) => `${Math.round(p.x * 1e6)},${Math.round(p.y * 1e6)}`).join(" ");
    expect(
      pcb.traces
        .map((t) => t.pointsNm.map((p) => `${p.x},${p.y}`).join(" "))
        .sort(),
    ).toEqual(
      nodes(board, "segment")
        .map((s) => line(yUp(values(s, "start")), yUp(values(s, "end"))))
        .sort(),
    );
    const spot = (p: Pt): string => `${p.x},${p.y}`;
    expect(pcb.vias.map((v) => spot(v.centerMm)).sort()).toEqual(
      nodes(board, "via").map((v) => spot(yUp(values(v, "at")))).sort(),
    );

    // Copper is on the net of the pads it connects, whatever KiCad calls it:
    // most nets here are "/LABEL" or "Net-(…)", which OpenPCB has no name for.
    const netByName = new Map(
      footprints.flatMap((fp) => {
        const id = pcb.placements.find((p) => p.reference === fp.reference)!.id;
        return fp.pads.flatMap((pad) =>
          pad.net && pcb.padNets?.[`${id}|${pad.number}`]
            ? [[pad.net, pcb.padNets[`${id}|${pad.number}`]!] as const]
            : [],
        );
      }),
    );
    const nameByOrdinal = new Map(
      nodes(board, "net").map((n) => [n[1], String(n[2])]),
    );
    const netOfNode = (node: Node): string =>
      netByName.get(nameByOrdinal.get(values(node, "net")[0] as number)!)!;
    expect(
      pcb.traces
        .map((t) => `${t.pointsNm.map((p) => `${p.x},${p.y}`).join(" ")} ${t.netId}`)
        .sort(),
    ).toEqual(
      nodes(board, "segment")
        .map((s) => `${line(yUp(values(s, "start")), yUp(values(s, "end")))} ${netOfNode(s)}`)
        .sort(),
    );
    expect(pcb.vias.map((v) => `${spot(v.centerMm)} ${v.netId}`).sort()).toEqual(
      nodes(board, "via")
        .map((v) => `${spot(yUp(values(v, "at")))} ${netOfNode(v)}`)
        .sort(),
    );
    // The board's one zone is on both sides, which is two zones here.
    expect(pcb.zones.map((z) => `${z.layer} ${z.netId}`).sort()).toEqual(
      ["B.Cu", "F.Cu"].map((side) => `${side} ${netOfNode(nodes(board, "zone")[0]!)}`),
    );
    expect(
      result.warnings.filter((w) => /^kicad_net_/.test(w.code)),
    ).toEqual([]);

    const edges = [...nodes(board, "gr_line"), ...nodes(board, "gr_arc")]
      .filter((g) => values(g, "layer")[0] === "Edge.Cuts")
      .flatMap((g) => [yUp(values(g, "start")), yUp(values(g, "end"))]);
    const outline = pcb.board.outline;
    expect(outline.centerMm.x).toBeCloseTo(
      (Math.min(...edges.map((p) => p.x)) + Math.max(...edges.map((p) => p.x))) / 2, 4);
    expect(outline.centerMm.y).toBeCloseTo(
      (Math.min(...edges.map((p) => p.y)) + Math.max(...edges.map((p) => p.y))) / 2, 4);

    // The store reads this stamp to tell a correct board from a mirrored one.
    const log = getSharedDb()
      .select()
      .from(commandLog)
      .where(eq(commandLog.designId, result.designId))
      .get()!;
    expect(JSON.parse(log.commandJson).frame).toEqual({
      frame: "kicad-canonical-v1",
      kicadBoardTransformVersion: 1,
    });
    const schematic = (await sdk.getSchematicProjection(result.designId))!;
    expect(schematic).not.toHaveProperty("mirroredKicadImport");

    // DRC judges the board by its own rules: the errors KiCad reports for it
    // too. U1 pad 7 has no copper on it in the source file.
    expect(pcb.board.netClasses.map((c) => c.name)).toEqual(["Default"]);
    const report = (await sdk.runDrc(result.designId))!;
    expect(
      report.violations.filter((v) => v.severity === "error").map((v) => v.code),
    ).toEqual(["UNCONNECTED_NET"]);
  }, 60_000);
});

// ── Synthetic board ────────────────────────────────────────────────────────

interface Placed {
  ref: string;
  at: [number, number, number];
  back?: boolean;
  /** Schematic symbol angle and mirror. */
  sch: [number, "x" | "y" | null];
  /** Width of pad 1; a different one makes a different footprint. */
  pad1Width?: number;
}

const PLACED: Placed[] = [
  { ref: "U1", at: [20, 20, 0], sch: [0, null] },
  { ref: "U2", at: [40, 20, 30], sch: [90, null] },
  { ref: "U3", at: [60, 20, 0], back: true, sch: [0, "x"] },
  { ref: "U4", at: [80, 20, 90], back: true, sch: [0, "y"] },
  { ref: "U5", at: [20, 40, 30], back: true, sch: [90, "x"] },
  { ref: "U6", at: [40, 40, -90], sch: [270, "y"] },
  { ref: "U7", at: [60, 40, 0], sch: [180, null], pad1Width: 1.4 },
];

/** Library form: number, x, y, own angle. No two axes of it are symmetric. */
const PADS: Array<[string, number, number, number]> = [
  ["1", -2, -1, 0],
  ["2", 2, -1, 45],
  ["3", 1.5, 2, 90],
];
const PINS: Array<[string, number, number]> = [
  ["1", -5.08, 2.54],
  ["2", 5.08, 2.54],
  ["3", 0, -7.62],
];
/** Every pin is on a net shared with another part, so a swapped pin shows. */
const netOf = (index: number, pin: number): string =>
  `N${(index + pin * 2) % PLACED.length}`;

/**
 * KiCad flips a footprint about its x axis (`FOOTPRINT::Flip`, `PAD::Flip`):
 * the file holds negated child y and angle and the B.* layers.
 */
function footprintText(p: Placed, index: number): string {
  const [x, y, theta] = p.at;
  const s = p.back ? -1 : 1;
  const side = p.back ? "B" : "F";
  const pads = PADS.map(([number, px, py, own], i) => {
    const at = `(at ${px} ${s * py} ${s * own + theta})`;
    const net = `(net ${((index + i * 2) % PLACED.length) + 1} "${netOf(index, i)}")`;
    const width = number === "1" ? (p.pad1Width ?? 1) : 1;
    return number === "3"
      ? `(pad "3" thru_hole oval ${at} (size 1.6 2.4) (drill 0.8 (offset 0.3 ${s * 0.4})) (layers "*.Cu" "*.Mask") ${net})`
      : `(pad "${number}" smd rect ${at} (size ${width} 0.6) (layers "${side}.Cu" "${side}.Paste" "${side}.Mask") ${net})`;
  });
  return `(footprint "Test:ASYM" (layer "${side}.Cu") (at ${x} ${y} ${theta})
    (property "Reference" "${p.ref}" (at 0 ${s * -3} ${theta}) (layer "${side}.SilkS"))
    (property "Value" "ASYM" (at 0 ${s * 3} ${theta}) (layer "${side}.Fab"))
    (fp_line (start -3 ${s * -2}) (end 3 ${s * -2}) (stroke (width 0.12) (type solid)) (layer "${side}.SilkS"))
    ${pads.join("\n    ")})`;
}

/** Where KiCad draws a pin: library y up, sheet y down, then the mirror. */
function pinOnSheet(at: Pt, pin: Pt, deg: number, mirror: "x" | "y" | null): Pt {
  const a = (deg * Math.PI) / 180;
  const x = Math.round((pin.x * Math.cos(a) - pin.y * Math.sin(a)) * 1e4) / 1e4;
  const y = -Math.round((pin.x * Math.sin(a) + pin.y * Math.cos(a)) * 1e4) / 1e4;
  return {
    x: at.x + (mirror === "y" ? -x : x),
    y: at.y + (mirror === "x" ? -y : y),
  };
}

function schematicText(): string {
  const items = PLACED.map((p, index) => {
    const at = { x: 50.8 + index * 25.4, y: 50.8 };
    const [deg, mirror] = p.sch;
    const wires = PINS.map(([, px, py], i) => {
      const pin = pinOnSheet(at, { x: px, y: py }, deg, mirror);
      const end = `${pin.x} ${pin.y + 1.27}`;
      return `(wire (pts (xy ${pin.x} ${pin.y}) (xy ${end}))) (label "${netOf(index, i)}" (at ${end} 0))`;
    });
    return `(symbol (lib_id "Test:ASYM") (at ${at.x} ${at.y} ${deg}) ${mirror ? `(mirror ${mirror})` : ""} (unit 1)
      (property "Reference" "${p.ref}" (at 0 0 0)) (property "Value" "ASYM" (at 0 0 0)))
      ${wires.join("\n      ")}`;
  });
  const pins = PINS.map(
    ([number, x, y]) =>
      `(pin passive line (at ${x} ${y} 0) (length 1.27) (name "P${number}") (number "${number}"))`,
  );
  return `(kicad_sch (version 20231120) (generator eeschema)
    (lib_symbols (symbol "Test:ASYM"
      (property "Reference" "U" (at 0 0 0)) (property "Value" "ASYM" (at 0 0 0))
      (symbol "ASYM_1_1" ${pins.join(" ")})))
    ${items.join("\n    ")})`;
}

const HALF = Math.SQRT1_2;

function boardText(extra = "", placed = PLACED): string {
  return `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
    (net 0 "") ${PLACED.map((_, i) => `(net ${i + 1} "N${i}")`).join(" ")}
    ${placed.map(footprintText).join("\n    ")}
    (arc (start 75 50) (mid ${70 + 5 * HALF} ${50 + 5 * HALF}) (end 70 55) (width 0.25) (layer "F.Cu") (net 1))
    (gr_circle (center 12 48) (end 13.5 48) (layer "Edge.Cuts"))
    (gr_line (start 85 38) (end 91 38) (layer "Edge.Cuts"))
    (gr_arc (start 91 38) (mid 92 39) (end 91 40) (layer "Edge.Cuts"))
    (gr_line (start 91 40) (end 85 40) (layer "Edge.Cuts"))
    (gr_arc (start 85 40) (mid 84 39) (end 85 38) (layer "Edge.Cuts"))
    (gr_line (start 10 10) (end 95 10) (layer "Edge.Cuts"))
    (gr_arc (start 95 10) (mid ${95 + 5 * HALF} ${15 - 5 * HALF}) (end 100 15) (layer "Edge.Cuts"))
    (gr_line (start 100 15) (end 100 60) (layer "Edge.Cuts"))
    (gr_line (start 100 60) (end 10 60) (layer "Edge.Cuts"))
    (gr_line (start 10 60) (end 10 10) (layer "Edge.Cuts"))
    ${extra})`;
}

function projectZip(board: string): Uint8Array {
  return packZip(
    [
      ["asym.kicad_pro", JSON.stringify({ meta: { version: 1 } })],
      ["asym.kicad_sch", schematicText()],
      ["asym.kicad_pcb", board],
    ].map(([fileName, text]) => ({
      kind: "csv.bom" as const,
      fileName: fileName!,
      text: text!,
    })),
    new Date(0),
  );
}

async function importBoard(sdk: DesignerSDK, board: string) {
  const result = await sdk.commitKicadProject({
    archiveFileName: "asym.zip",
    archiveBytes: projectZip(board),
  });
  return { result, pcb: (await sdk.getPcbProjection(result.designId))! };
}

describe("KiCad project import, synthetic board", () => {
  test("back-side and rotated parts, mirrored symbols: pads and nets match", async () => {
    const { sdk } = await bootDesignerRuntime("kicad-pads-synthetic");
    const { result, pcb } = await importBoard(sdk, boardText());
    const compared = comparePads(readFootprints(readSexpr(boardText())), pcb);
    expect(compared).toMatchObject({ ...CLEAN, matched: 21 });
    expect(compared.kicadNets).toHaveLength(7);
    expect(compared.importedNets).toEqual(compared.kicadNets);
    expect(padWarnings(result.warnings)).toEqual([]);

    const placed = (ref: string) =>
      pcb.placements.find((p) => p.reference === ref)!;
    // KF1 §3: a back-side part is mirrored and turned by a further 180°.
    expect(
      ["U3", "U4", "U5"].map((r) => [placed(r).rotationDeg, placed(r).mirrored]),
    ).toEqual([[180, true], [270, true], [210, true]]);
    expect(placed("U2")).toMatchObject({ rotationDeg: 30, mirrored: false });

    // One library footprint however it was placed; the edited pad is a second.
    expect(new Set(PLACED.slice(0, 6).map((p) => placed(p.ref).componentId)).size).toBe(1);
    expect(placed("U7").componentId).not.toBe(placed("U1").componentId);
    expect(result.warnings.map((w) => w.code)).toContain(
      "footprint_instance_variants",
    );
    for (const p of pcb.placements)
      expect(
        p.footprint.preview!.labels.map((l) => l.text),
      ).not.toContain(p.reference);
  });

  test("the pins of mirrored symbols sit where KiCad draws them", async () => {
    const { sdk } = await bootDesignerRuntime("kicad-pads-mirror");
    const { result } = await importBoard(sdk, boardText());
    const schematic = (await sdk.getSchematicProjection(result.designId))!;
    PLACED.forEach((p, index) => {
      const part = schematic.parts.find((s) => s.reference === p.ref)!;
      const at = { x: 50.8 + index * 25.4, y: 50.8 };
      expect(part.mirrored).toBe(p.sch[1] !== null);
      for (const [number, x, y] of PINS) {
        const expected = pinOnSheet(at, { x, y }, ...p.sch);
        const pin = part.pins.find((q) => q.number === number)!;
        expect([p.ref, number, pin.worldPositionNm]).toEqual([
          p.ref,
          number,
          {
            x: Math.round(expected.x * 1e6),
            y: Math.round(-expected.y * 1e6),
          },
        ]);
      }
    });
  });

  test("arcs keep their centre and bulge, inner edges become cutouts", async () => {
    const { sdk } = await bootDesignerRuntime("kicad-pads-arcs");
    const { result, pcb } = await importBoard(sdk, boardText());
    const points = pcb.traces.flatMap((t) => t.pointsNm);
    expect(points).toContainEqual({ x: 75_000_000, y: -50_000_000 });
    expect(points).toContainEqual({ x: 70_000_000, y: -55_000_000 });
    for (const p of points) {
      // Quarter circle about (70, 50) that bulges towards (+x, +y down).
      expect(Math.hypot(p.x - 70e6, p.y + 50e6)).toBeCloseTo(5e6, -1);
      expect(p.x).toBeGreaterThanOrEqual(70e6 - 1);
      expect(p.y).toBeLessThanOrEqual(-50e6 + 1);
    }

    const { outline, cutouts } = pcb.board;
    expect(outline).toMatchObject({ kind: "contour" });
    expect([outline.widthMm, outline.heightMm]).toEqual([90, 50]);
    expect(outline.centerMm).toEqual({ x: 55, y: -35 });
    const corner =
      outline.kind === "contour"
        ? outline.segments.filter((s) => s.type === "arc")
        : [];
    expect(corner).toHaveLength(2);
    for (const arc of corner) {
      expect(arc.type === "arc" && arc.centerMm.x).toBeCloseTo(95, 6);
      expect(arc.type === "arc" && arc.centerMm.y).toBeCloseTo(-15, 6);
    }
    // The two cutouts come first in the file and must not become the outline.
    expect(
      cutouts!.map(({ shape }) => [
        shape.kind,
        ...[shape.widthMm, shape.heightMm, shape.centerMm.x, shape.centerMm.y].map(
          (v) => Math.round(v * 1e4) / 1e4,
        ),
      ]),
    ).toEqual([
      ["contour", 8, 2, 88, -39],
      ["circle", 3, 3, 12, -48],
    ]);
    expect(result.warnings.map((w) => w.code)).not.toContain(
      "board_outline_approximated",
    );
  });

  test("an edge that belongs to no closed loop is reported", async () => {
    const { sdk } = await bootDesignerRuntime("kicad-pads-open-edge");
    const { result } = await importBoard(
      sdk,
      boardText('(gr_line (start 30 30) (end 35 30) (layer "Edge.Cuts"))'),
    );
    expect(result.warnings.map((w) => w.code)).toContain(
      "board_outline_approximated",
    );
  });

  test("a second project with the same library ids gets its own footprints", async () => {
    const { sdk } = await bootDesignerRuntime("kicad-pads-reuse");
    const first = await importBoard(sdk, boardText());
    const again = await importBoard(sdk, boardText());
    const componentOf = (pcb: PcbProjection, ref: string) =>
      pcb.placements.find((p) => p.reference === ref)!.componentId;
    for (const { ref } of PLACED)
      expect(componentOf(again.pcb, ref)).toBe(componentOf(first.pcb, ref));

    const edited = PLACED.map((p) => ({ ...p, pad1Width: 0.8 }));
    const other = await importBoard(sdk, boardText("", edited));
    expect(componentOf(other.pcb, "U1")).not.toBe(componentOf(first.pcb, "U1"));
    expect(
      comparePads(readFootprints(readSexpr(boardText("", edited))), other.pcb),
    ).toMatchObject({ ...CLEAN, matched: 21 });
  });

  test("a board whose pads disagree with the schematic gets one warning naming the part", async () => {
    const { sdk } = await bootDesignerRuntime("kicad-pads-mismatch");
    // U6 pad 2 moves from net N0 to N3 on the board only.
    const swapped = boardText().replace(
      /("U6"[\s\S]*?\(pad "2"[\s\S]*?)\(net 1 "N0"\)/,
      '$1(net 4 "N3")',
    );
    expect(swapped).not.toBe(boardText());
    const { result } = await importBoard(sdk, swapped);
    const warnings = padWarnings(result.warnings);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      severity: "warning",
      message: "Some pads don't match the KiCad board (net): U6.",
    });
  });

  test("a footprint that can't be imported is named and the other parts still match", async () => {
    const { sdk } = await bootDesignerRuntime("kicad-pads-unsupported");
    // U1 pad 1 gets extra copper drawn as a custom shape.
    const custom = boardText().replace(
      /\(pad "1" smd rect (.*)\)$/m,
      '(pad "1" smd custom $1 (options (clearance outline) (anchor rect)) (primitives (gr_poly (pts (xy 0 0) (xy 2 0) (xy 2 2)) (width 0) (fill yes))))',
    );
    expect(custom).not.toBe(boardText());
    const { result, pcb } = await importBoard(sdk, custom);
    const unresolved = result.warnings.filter(
      (w) => w.code === "component_unresolved",
    );
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]!.message).toStartWith("U1: ");
    expect(unresolved[0]!.message).toContain("custom copper shape");
    const others = readFootprints(readSexpr(custom)).slice(1);
    expect(pcb.placements).toHaveLength(others.length);
    const compared = comparePads(others, pcb);
    expect(compared).toMatchObject({ ...CLEAN, matched: 18 });
    expect(compared.importedNets).toEqual(compared.kicadNets);
    expect(padWarnings(result.warnings)).toEqual([]);
  });

  test("the check sees a moved, flipped, missing and extra pad", async () => {
    const { sdk } = await bootDesignerRuntime("kicad-pads-check");
    const { pcb } = await importBoard(sdk, boardText());
    const check = (change: (p: PcbPlacedPart) => PcbPlacedPart) =>
      checkImportedPads({
        pcb: parseKicadPcb(boardText()),
        footprintNodes: readBoardFootprintNodes(boardText()),
        frame: KICAD_CANONICAL_FRAME_V1,
        layerCount: 2,
        placements: pcb.placements.map((p) =>
          p.reference === "U2" ? change(p) : p,
        ),
        partIdByRefdes: new Map(
          pcb.placements.map((p) => [p.reference, p.partId]),
        ),
        padNetIds: new Map(Object.entries(pcb.padNets ?? {})),
      })?.message ?? null;
    const withPads = (
      p: PcbPlacedPart,
      pads: ReturnType<typeof placementPads>,
    ): PcbPlacedPart => ({
      ...p,
      footprint: {
        ...p.footprint,
        preview: { ...p.footprint.preview!, pads: [...pads] },
      },
    });
    expect(check((p) => p)).toBeNull();
    const at = (d: number) => (p: PcbPlacedPart) => ({
      ...p,
      positionMm: { x: p.positionMm.x + d, y: p.positionMm.y },
    });
    expect(check(at(0.0009))).toBeNull();
    expect(check(at(0.0011))).toBe(
      "Some pads don't match the KiCad board (position): U2.",
    );
    const onBack = (p: PcbPlacedPart) =>
      withPads(
        p,
        placementPads(p).map((pad) =>
          pad.layer === "F.Cu" ? { ...pad, layer: "B.Cu" } : pad,
        ),
      );
    expect(check(onBack)).toBe(
      "Some pads don't match the KiCad board (layer): U2.",
    );
    expect(check((p) => withPads(p, placementPads(p).slice(1)))).toBe(
      "Some pads don't match the KiCad board (missing pad): U2.",
    );
    expect(
      check((p) => withPads(p, [...placementPads(p), placementPads(p)[0]!])),
    ).toBe("Some pads don't match the KiCad board (extra pad): U2.");
  });

  test("the import frame follows the library intake's own stamp", () => {
    expect(selectImportFrame()).toBe(KICAD_CANONICAL_FRAME_V1);
  });
});
