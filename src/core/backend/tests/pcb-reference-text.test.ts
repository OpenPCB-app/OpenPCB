/** One part's own place for its printed reference name: the override, the planner and the stored command. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { DesignerCommand, PcbPlacedPart, PcbReferenceText } from "../../../sdks/designer";
import { resetCaptureRuntimeForTesting } from "../../../modules/designer/backend/capture";
import { replaceSchematicProjection } from "../../../modules/designer/backend/projection-world";
import { designHeads } from "../../../modules/designer/backend/schema";
import { checkSilkscreen } from "../../../shared/drc/checks/silkscreen";
import { buildDrcContext } from "../../../shared/drc/drc-context";
import { crowdedReferenceTexts, planReferenceTexts, referenceTextAt, referenceTextBeside } from "../../../shared/rendering/pcb/artwork/reference-text-plan";
import { buildSilkArtwork } from "../../../shared/rendering/pcb/artwork/silk-artwork";
import { withReferenceText } from "../../../shared/rendering/pcb/reference-text";
import { getSharedDb, resetSharedSqliteForTesting } from "../db/sqlite-client";
import { openReceiptStore } from "./designer-operation-receipts-harness";
import { boardWithRules, pad, projection } from "./helpers/drc-fixtures";
import { ercPart, ercProjection } from "./helpers/erc-fixtures";

type Pose = Partial<Pick<PcbPlacedPart, "rotationDeg" | "layer" | "mirrored" | "referenceText">>;

/** A chip resistor whose library name stands 1.5 mm above the middle. */
function chip(id: string, x: number, y: number, pose: Pose = {}): PcbPlacedPart {
  return {
    id, partId: id, componentId: "c", reference: id, positionMm: { x, y }, rotationDeg: 0, mirrored: false, layer: "F.Cu", ...pose,
    footprint: { footprintId: "chip", name: "chip", mountType: "smd", sourceHash: null, preview: {
      kind: "footprint", units: "mm", name: "chip", warnings: [], bounds: { x: -1.5, y: -0.75, width: 3, height: 1.5 },
      pads: [pad("1", { x: -0.9, y: 0 }, 0.8, 1), pad("2", { x: 0.9, y: 0 }, 0.8, 1)], graphics: [],
      labels: [
        { id: "name", text: "REF**", at: { x: 0, y: 1.5 }, fontSizeMm: 1, rotationDeg: 0, anchorX: "center", anchorY: "middle", layer: "F.SilkS", role: "reference" },
        { id: "fab", text: "${REFERENCE}", at: { x: 0, y: 0 }, fontSizeMm: 0.5, rotationDeg: 0, anchorX: "center", anchorY: "middle", layer: "F.Fab", role: "footprint-text" },
      ],
    } },
  } as unknown as PcbPlacedPart;
}

const board = (widthMm = 40, heightMm = 30) => boardWithRules({ fabricator: "jlcpcb_2l", outline: { kind: "rect", widthMm, heightMm, centerMm: { x: 0, y: 0 } } });
const sheet = (placements: PcbPlacedPart[], settings = board()) => projection({ placements, board: settings });
const ink = (placement: PcbPlacedPart) => {
  const points = buildSilkArtwork({ placements: [placement], overlayShapes: [], overlayTexts: [] }).strokes.flatMap((stroke) => stroke.pointsMm);
  const [x, y] = [points.map((point) => point.x), points.map((point) => point.y)];
  return { width: Math.max(...x) - Math.min(...x), height: Math.max(...y) - Math.min(...y), x: (Math.max(...x) + Math.min(...x)) / 2, y: (Math.max(...y) + Math.min(...y)) / 2 };
};
const textFindings = (placements: PcbPlacedPart[], settings = board()) =>
  checkSilkscreen(buildDrcContext(sheet(placements, settings))).filter((item) => item.message.includes("text"));

function tidy(placements: PcbPlacedPart[], settings = board(), placementIds?: ReadonlySet<string>) {
  const plan = planReferenceTexts(sheet(placements, settings), { placementIds });
  const texts = new Map(plan.updates.map((item) => [item.placementId, item.text]));
  return { ...plan, placements: placements.map((item) => texts.has(item.id) ? withReferenceText({ ...item, referenceText: texts.get(item.id) }) : item) };
}

const POSES: Array<[string, Pose]> = [0, 90, 180, 270].flatMap((rotationDeg): Array<[string, Pose]> => [
  [`${rotationDeg}° top`, { rotationDeg }], [`${rotationDeg}° bottom`, { rotationDeg, layer: "B.Cu", mirrored: true }], [`${rotationDeg}° top, mirrored`, { rotationDeg, mirrored: true }]]);

describe("a name with a place of its own", () => {
  for (const [name, pose] of POSES) {
    test(`${name}: the name is printed where it was asked for, and reads as asked`, () => {
      for (const angle of [0, 90]) {
        const placement = chip("R1", 5, -3, pose);
        const printed = ink(withReferenceText({ ...placement, referenceText: referenceTextAt(placement, { x: 8, y: 1 }, angle) }));
        // The anchor is the middle of the text's cell, half a letter gap beside the middle of its ink.
        expect(Math.hypot(printed.x - 8, printed.y - 1)).toBeLessThan(0.2);
        expect(printed.width > printed.height).toBe(angle === 0);
      }
    });
  }

  test("only the printed name changes; the one on the fabrication layer stays", () => {
    const moved = withReferenceText(chip("R1", 0, 0, { referenceText: { atMm: { x: 3, y: 0 }, rotationDeg: 90, heightMm: 0.8 } })).footprint.preview!.labels;
    expect(moved.map((label) => [label.id, label.at, label.fontSizeMm])).toEqual([["fab", { x: 0, y: 0 }, 0.5], ["name", { x: 3, y: 0 }, 0.8]]);
    const hidden = withReferenceText(chip("R1", 0, 0, { referenceText: { atMm: { x: 3, y: 0 }, rotationDeg: 0, hidden: true } })).footprint.preview!.labels;
    expect(hidden.map((label) => label.id)).toEqual(["fab"]);
  });

  test("a footprint without a printed name gets one", () => {
    const placement = chip("R1", 0, 0);
    Object.assign(placement.footprint.preview!, { labels: [] });
    expect(ink(withReferenceText({ ...placement, referenceText: { atMm: { x: 0, y: 2 }, rotationDeg: 0 } })).y).toBeCloseTo(2, 6);
  });
});

describe("finding a readable place", () => {
  test("names that read well stay, and so does the result of a first run", () => {
    expect(tidy([chip("R1", 0, 0), chip("R2", 8, 0)]).updates).toEqual([]);
    const crowd = [chip("R1", 0, 0), chip("R2", 0, 1.8), chip("R3", 0, 3.6), chip("R4", 3.4, 1.8)];
    const once = tidy(crowd);
    expect(once.updates.length).toBeGreaterThan(0);
    expect(tidy(once.placements).updates).toEqual([]);
  });

  for (const [name, pose] of POSES) {
    test(`${name}: a stack of parts ends without a name on a pad or on another name`, () => {
      const crowd = [chip("R1", 0, 0, pose), chip("R2", pose.rotationDeg! % 180 ? 1.8 : 0, pose.rotationDeg! % 180 ? 0 : 1.8, pose), chip("R3", pose.rotationDeg! % 180 ? 3.6 : 0, pose.rotationDeg! % 180 ? 0 : 3.6, pose)];
      expect(textFindings(crowd).length).toBeGreaterThan(0);
      const { placements, crowded } = tidy(crowd);
      expect(crowded).toEqual([]);
      expect(textFindings(placements)).toEqual([]);
    });
  }

  test("a name comes back inside the board", () => {
    const edge = [chip("R1", 0, 14)];
    expect(textFindings(edge).map((item) => item.code)).toContain("SILK_TO_BOARD_EDGE");
    expect(textFindings(tidy(edge).placements)).toEqual([]);
  });

  test("only the names it was given move, and one without room is reported", () => {
    const crowd = [chip("R1", 0, 0), chip("R2", 0, 1.8)];
    expect(tidy(crowd, board(), new Set(["R2"])).updates).toEqual([]);
    expect(crowdedReferenceTexts(sheet(crowd))).toEqual(["R1"]);
    const tiny = board(3.2, 2);
    expect(tidy([chip("R1", 0, 0)], tiny).crowded).toEqual(["R1"]);
  });

  test("a part still beside the board is left alone", () => {
    expect(tidy([chip("R1", 60, 0), chip("R2", 60, 1.8)]).updates).toEqual([]);
  });

  test("the size a person chose is kept", () => {
    const crowd = [chip("R1", 0, 0, { referenceText: { atMm: { x: 0, y: 0.2 }, rotationDeg: 0, heightMm: 1.4 } })].map(withReferenceText);
    expect(tidy(crowd).updates[0]!.text.heightMm).toBe(1.4);
  });

  test("a board with 300 parts is done quickly", () => {
    const crowd = Array.from({ length: 300 }, (_, index) => chip(`R${index}`, -45 + (index % 25) * 3.7, -20 + Math.floor(index / 25) * 3.2));
    const started = performance.now();
    const { placements } = tidy(crowd, board(100, 60));
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(textFindings(placements, board(100, 60)).length).toBeLessThanOrEqual(textFindings(crowd, board(100, 60)).length);
  });
});

describe("the place a person asks for", () => {
  for (const [name, pose] of POSES) {
    test(`${name}: above, below, left, right and on the middle, lying flat and off the pads`, () => {
      const placement = chip("R1", 5, -3, pose);
      const at = (side: Parameters<typeof referenceTextBeside>[2]) => {
        const moved = withReferenceText({ ...placement, referenceText: referenceTextBeside(sheet([placement]), placement, side)! });
        if (side !== "centre") expect(textFindings([moved])).toEqual([]);
        return ink(moved);
      };
      const [above, below, left, right, centre] = [at("above"), at("below"), at("left"), at("right"), at("centre")];
      for (const item of [above, below, left, right]) expect(item.width).toBeGreaterThan(item.height);
      for (const [item, dx, dy] of [[above, 0, 1], [below, 0, -1], [left, -1, 0], [right, 1, 0], [centre, 0, 0]] as const) {
        const direction = (mm: number) => (Math.abs(mm) < 0.05 ? 0 : Math.sign(mm));
        expect([direction(item.x - 5), direction(item.y + 3)]).toEqual([dx, dy]);
      }
    });
  }

  test("a part beside the board and one with a hidden name get their place too", () => {
    const hidden = withReferenceText(chip("R1", 60, 0, { referenceText: { atMm: { x: 0, y: 1.5 }, rotationDeg: 0, heightMm: 0.8, hidden: true } }));
    const text = referenceTextBeside(sheet([hidden]), hidden, "above")!;
    expect(text).toMatchObject({ rotationDeg: 0, heightMm: 0.8 });
    expect(text.hidden).toBeUndefined();
    expect(text.atMm.y).toBeGreaterThan(0.5);
  });
});

describe("pcb_set_reference_texts", () => {
  const previousPath = process.env.OPENPCB_DB_PATH;
  let folder: string | undefined;
  afterEach(async () => {
    resetCaptureRuntimeForTesting();
    resetSharedSqliteForTesting();
    if (previousPath === undefined) delete process.env.OPENPCB_DB_PATH;
    else process.env.OPENPCB_DB_PATH = previousPath;
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  test("is stored, undone in one step, survives a new name and goes with another footprint", async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), "designer-reference-text-"));
    const store = await openReceiptStore(path.join(folder, "domain.sqlite"));
    const { id: designId } = await store.createDesign();
    const { footprint } = chip("R1", 0, 0);
    const show = (reference: string, footprintId = "chip") => replaceSchematicProjection(getSharedDb(), designId, ercProjection({ designId, revision: 0,
      parts: [{ ...ercPart([]), id: "part-1", reference, footprint: { ...footprint, footprintId } }] }), "2026-10-22T00:00:00.000Z");
    const read = async () => (await store.getPcbProjection(designId))!.placements[0]!;
    const send = (command: DesignerCommand) => store.dispatchCommand(designId, { commandId: crypto.randomUUID(), sessionId: "designer-pcb-session", aggregateId: designId,
      baseRevision: getSharedDb().select().from(designHeads).where(eq(designHeads.id, designId)).get()!.revision, issuedAt: Date.now(), command });
    show("R1");
    const { id: placementId } = await read();
    const text: PcbReferenceText = { atMm: { x: 2.5, y: -1 }, rotationDeg: 90 };

    expect((await send({ type: "pcb_set_reference_texts", updates: [{ placementId, text }] })).ok).toBe(true);
    const labels = (placement: PcbPlacedPart) => placement.footprint.preview!.labels.find((label) => label.id === "name");
    expect((await read()).referenceText).toEqual(text);
    expect(labels(await read())).toMatchObject({ at: text.atMm, rotationDeg: 90 });
    expect(await send({ type: "pcb_set_reference_texts", updates: [{ placementId, text: null }, { placementId: "gone", text }] }))
      .toEqual({ ok: false, code: "PCB_PLACEMENT_NOT_FOUND", placementId: "gone" });
    expect((await read()).referenceText).toEqual(text);

    show("R7");
    expect(await read()).toMatchObject({ reference: "R7", referenceText: text });
    await store.undo(designId, "designer-pcb-session");
    expect((await read()).referenceText).toBeUndefined();
    expect(labels(await read())).toMatchObject({ at: { x: 0, y: 1.5 } });

    await send({ type: "pcb_set_reference_texts", updates: [{ placementId, text }] });
    show("R7", "another");
    expect((await read()).referenceText).toBeUndefined();
  });
});
