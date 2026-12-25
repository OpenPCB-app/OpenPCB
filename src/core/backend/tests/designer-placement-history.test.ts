/**
 * Board placements across schematic edits: one row per part, and undo or redo
 * in the schematic brings a part back exactly where the board had it, whether
 * or not the board was looked at in between.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import type {
  DesignerCommand,
  DesignerDispatchResult,
  DesignerPcbProjection,
  DesignerSDK,
  PcbPlacedPart,
} from "../../../sdks";
import { getSharedSqlite } from "../db/sqlite-client";
import {
  bootDesignerRuntime,
  dispatchOk,
  envelope,
  importCapacitorComponent,
  TEST_SESSION,
} from "./helpers/designer-runtime";

const PCB_SESSION = "designer-pcb-session";

let sdk: DesignerSDK;
let componentId: string;

beforeAll(async () => {
  const runtime = await bootDesignerRuntime("placement-history");
  sdk = runtime.sdk;
  componentId = await importCapacitorComponent(runtime.server);
});

const board = async (designId: string): Promise<DesignerPcbProjection> =>
  (await sdk.getPcbProjection(designId))!;
const ok = (designId: string, command: DesignerCommand) => dispatchOk(sdk, designId, command);

async function send(
  designId: string,
  command: DesignerCommand,
  sessionId = TEST_SESSION,
): Promise<DesignerDispatchResult> {
  const head = await sdk.getSchematicProjection(designId);
  return sdk.dispatchCommand(designId, {
    ...envelope(designId, head!.revision, command),
    sessionId,
  });
}

const placementOf = (p: DesignerPcbProjection, partId: string): PcbPlacedPart | undefined =>
  p.placements.find((placement) => placement.partId === partId);

/** By part: undo puts restored parts in another order, which means nothing. */
const byPart = (p: DesignerPcbProjection) =>
  Object.fromEntries(p.placements.map((placement) => [placement.partId, placement]));

function storedRows(designId: string): PcbPlacedPart[] {
  return getSharedSqlite()
    .query("SELECT payload_json FROM designer_pcb_entities WHERE design_id = ? AND kind = 'placement'")
    .all(designId)
    .map((row) => JSON.parse((row as { payload_json: string }).payload_json));
}

/** A second row for the same part, as undo entries of older builds left it. */
function insertRow(designId: string, placement: PcbPlacedPart): void {
  getSharedSqlite()
    .query(
      "INSERT INTO designer_pcb_entities (id, design_id, kind, payload_json, created_at, updated_at) VALUES (?, ?, 'placement', ?, 't', 't')",
    )
    .run(placement.id, designId, JSON.stringify(placement));
}

async function placePart(designId: string, xNm = 0): Promise<string> {
  const result = await ok(designId, {
    type: "place_part",
    componentId,
    positionNm: { x: xNm, y: 0 },
  });
  return result.createdEntityId!;
}

/** `count` parts, the first moved, turned and flipped on the board. */
async function layout(count = 2) {
  const { id: designId } = await sdk.createDesign();
  const parts: string[] = [];
  for (let i = 0; i < count; i++) parts.push(await placePart(designId, i * 20_000_000));
  const { id: placementId } = placementOf(await board(designId), parts[0]!)!;
  for (const command of [
    { type: "pcb_move_placement", placementId, positionMm: { x: 5, y: 7 } },
    { type: "pcb_rotate_placement", placementId, rotationDeg: 90 },
    { type: "pcb_flip_placement", placementId },
  ] as DesignerCommand[]) {
    expect((await send(designId, command, PCB_SESSION)).ok).toBe(true);
  }
  return { designId, parts, laidOut: placementOf(await board(designId), parts[0]!)! };
}

const deletePart = (entityId: string): DesignerCommand => ({
  type: "delete_entity",
  entityKind: "part",
  entityId,
});

describe("undo of a schematic deletion", () => {
  for (const readBoard of [true, false]) {
    test(`restores the identical placement ${readBoard ? "after" : "without"} a board read`, async () => {
      const { designId, parts, laidOut } = await layout();
      await ok(designId, deletePart(parts[0]!));
      if (readBoard) expect((await board(designId)).placements).toHaveLength(1);
      expect((await sdk.undo(designId, TEST_SESSION)).ok).toBe(true);
      expect(placementOf(await board(designId), parts[0]!)).toEqual(laidOut);

      // The board's own undo stack still acts on the part the user sees.
      expect((await sdk.undo(designId, PCB_SESSION)).ok).toBe(true);
      expect(placementOf(await board(designId), parts[0]!)).toMatchObject({
        id: laidOut.id,
        layer: "F.Cu",
        positionMm: { x: 5, y: 7 },
      });
      expect(storedRows(designId)).toHaveLength(2);
    });
  }

  test("a multi-part delete in one batch restores every placement", async () => {
    const { designId, parts } = await layout(3);
    const before = byPart(await board(designId));
    await ok(designId, {
      type: "batch_commands",
      commands: parts.map(deletePart),
    } as DesignerCommand);
    expect((await board(designId)).placements).toEqual([]);
    expect((await sdk.undo(designId, TEST_SESSION)).ok).toBe(true);
    expect(byPart(await board(designId))).toEqual(before);
  });

  test("redo of place_part and duplicate_part finds the placement again", async () => {
    const { designId, parts, laidOut } = await layout(1);
    const copy = (
      await ok(designId, {
        type: "duplicate_part",
        partId: parts[0]!,
        positionNm: { x: 40_000_000, y: 0 },
      } as DesignerCommand)
    ).createdEntityId!;
    const copyPlacement = placementOf(await board(designId), copy)!;
    await send(
      designId,
      { type: "pcb_move_placement", placementId: copyPlacement.id, positionMm: { x: -5, y: -7 } },
      PCB_SESSION,
    );
    const before = byPart(await board(designId));
    for (let i = 0; i < 2; i++) expect((await sdk.undo(designId, TEST_SESSION)).ok).toBe(true);
    expect((await board(designId)).placements).toEqual([]);
    for (let i = 0; i < 2; i++) expect((await sdk.redo(designId, TEST_SESSION)).ok).toBe(true);
    const after = byPart(await board(designId));
    expect(after).toEqual(before);
    expect(after[parts[0]!]).toEqual(laidOut);
  });
});

describe("a deleted part is not on the board", () => {
  test("its stored placement does not block a route through its pads", async () => {
    const { designId, parts, laidOut } = await layout(1);
    await ok(designId, deletePart(parts[0]!));
    const { x, y } = laidOut.positionMm;
    const nm = (mm: number) => Math.round(mm * 1e6);
    const routed = await send(designId, {
      type: "pcb_add_trace",
      layer: "B.Cu",
      pointsNm: [
        { x: nm(x), y: nm(y - 4) },
        { x: nm(x), y: nm(y + 4) },
      ],
      widthMm: 0.3,
      netId: null,
      netClassId: "default",
      segmentMode: "manhattan-90",
    } as DesignerCommand);
    expect(routed.ok).toBe(true);
  });

  test("no board command can edit it, so undo finds it untouched", async () => {
    const { designId, parts, laidOut } = await layout(1);
    await ok(designId, deletePart(parts[0]!));
    const { id: placementId } = laidOut;
    const positionMm = { x: -9, y: -9 };
    const commands: DesignerCommand[] = [
      { type: "pcb_move_placement", placementId, positionMm },
      { type: "pcb_move_placements", updates: [{ placementId, positionMm }] },
      { type: "pcb_rotate_placement", placementId, rotationDeg: 180 },
      { type: "pcb_flip_placement", placementId },
      { type: "pcb_flip_placements", placementIds: [placementId] },
      { type: "pcb_delete_placement", placementId },
    ];
    for (const command of commands) {
      expect(await send(designId, command)).toEqual({
        ok: false,
        code: "PCB_PLACEMENT_NOT_FOUND",
        placementId,
      });
    }
    expect((await sdk.undo(designId, TEST_SESSION)).ok).toBe(true);
    expect((await board(designId)).placements).toEqual([laidOut]);
  });

  test("its row goes once no undo entry can bring the part back", async () => {
    const { designId, parts } = await layout(2);
    await ok(designId, deletePart(parts[0]!));
    expect(storedRows(designId)).toHaveLength(2);
    getSharedSqlite()
      .query("UPDATE designer_session_histories SET undo_stack_json = '[]', redo_stack_json = '[]' WHERE design_id = ?")
      .run(designId);
    await ok(designId, deletePart(parts[1]!));
    expect(storedRows(designId).map((row) => row.partId)).toEqual([parts[1]!]);
  });
});

describe("one placement per part", () => {
  test("stored duplicates are healed: the row on the board wins over the staged one", async () => {
    for (const ghostFirst of [true, false]) {
      const { designId, parts, laidOut } = await layout(1);
      // Projection substitutes the part value. The row retains the library label.
      const [stored] = storedRows(designId);
      expect(stored!.id).toBe(laidOut.id);
      const staged = { ...stored!, id: crypto.randomUUID(), positionMm: { x: 200, y: 30 } };
      if (ghostFirst) {
        getSharedSqlite().query("DELETE FROM designer_pcb_entities WHERE id = ?").run(laidOut.id);
        insertRow(designId, staged);
        insertRow(designId, stored!);
      } else insertRow(designId, staged);
      const p = await board(designId);
      expect(p.placements).toEqual([laidOut]);
      expect(storedRows(designId)).toEqual([stored]);
      expect(placementOf(p, parts[0]!)!.id).toBe(laidOut.id);
    }
  });

  test("undo that restores an old row replaces the one staged meanwhile", async () => {
    // On the board, and parked beside it like the staged row.
    for (const positionMm of [{ x: 5, y: 7 }, { x: 200, y: 7 }]) {
      const { designId, parts, laidOut } = await layout(1);
      for (const command of [
        { type: "pcb_move_placement", placementId: laidOut.id, positionMm },
        { type: "pcb_flip_placement", placementId: laidOut.id },
      ] as DesignerCommand[]) {
        expect((await send(designId, command, PCB_SESSION)).ok).toBe(true);
      }
      // What a build that dropped the row on read left behind: the undo stack
      // names the old row, the table holds a freshly staged one.
      getSharedSqlite().query("DELETE FROM designer_pcb_entities WHERE id = ?").run(laidOut.id);
      // Its id sorts last, so the restored row does not win by order alone.
      insertRow(designId, { ...laidOut, id: `z-${crypto.randomUUID()}`, positionMm: { x: 210, y: 7 } });
      expect((await sdk.undo(designId, PCB_SESSION)).ok).toBe(true);
      expect(storedRows(designId).map((row) => row.id)).toEqual([laidOut.id]);
      expect(placementOf(await board(designId), parts[0]!)).toMatchObject({
        id: laidOut.id,
        positionMm,
        rotationDeg: 90,
      });
    }
  });
});

describe("pcb_delete_placement", () => {
  test("is refused: the part is deleted in the schematic", async () => {
    const { designId, laidOut } = await layout(1);
    const result = await send(designId, { type: "pcb_delete_placement", placementId: laidOut.id });
    expect(result).toEqual({
      ok: false,
      code: "PCB_PLACEMENT_IN_SCHEMATIC",
      placementId: laidOut.id,
      detail: `Delete ${laidOut.reference} in the schematic`,
    });
    expect((await board(designId)).placements).toEqual([laidOut]);
  });
});

describe("a position no board reaches", () => {
  test("is refused, alone or among others, and nothing moves", async () => {
    const { designId, laidOut } = await layout(1);
    const far = { x: 5_000_000, y: 0 };
    for (const command of [
      { type: "pcb_move_placement", placementId: laidOut.id, positionMm: far },
      {
        type: "pcb_move_placements",
        updates: [
          { placementId: laidOut.id, positionMm: { x: 1, y: 1 } },
          { placementId: laidOut.id, positionMm: far },
        ],
      },
    ] as DesignerCommand[]) {
      expect(await send(designId, command, PCB_SESSION)).toEqual({
        ok: false,
        code: "INVALID_PART_POSITION",
        partId: laidOut.partId,
        detail: `${laidOut.reference} cannot stand at 5000000, 0 mm: a board reaches 10000 mm from the origin at most. Give positions in millimetres.`,
      });
    }
    expect((await board(designId)).placements).toEqual([laidOut]);
  });
});
