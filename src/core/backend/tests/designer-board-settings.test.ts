import { beforeAll, describe, expect, test } from "bun:test";
import type {
  DesignerCommand,
  DesignerPcbAddViaCommand,
  DesignerSDK,
} from "../../../sdks/designer";
import { layerCountChangeProblem } from "../../../modules/designer/backend/pcb/layer-count-change";
import { placementPads } from "../../../shared/pcb-geometry/pad-geometry";
import {
  bootDesignerRuntime,
  dispatchOk,
  envelope,
  importCapacitorComponent,
  placeCapacitors,
  postCommand,
  TEST_SESSION,
  type TestServer,
} from "./helpers/designer-runtime";

let sdk: DesignerSDK;
let server: TestServer;

beforeAll(async () => {
  ({ sdk, server } = await bootDesignerRuntime("designer-board-settings"));
});

async function newDesign(): Promise<string> {
  return (await sdk.createDesign({ name: "Board settings" })).id;
}

async function board(designId: string) {
  return (await sdk.getPcbProjection(designId))!.board;
}

/** Dispatch a command that must be refused; returns the reason. */
async function refusal(designId: string, command: DesignerCommand): Promise<string> {
  const before = await board(designId);
  const head = await sdk.getSchematicProjection(designId);
  const result = await sdk.dispatchCommand(
    designId,
    envelope(designId, head!.revision, command),
  );
  expect(await board(designId)).toEqual(before);
  if (result.ok) throw new Error(`${command.type} was accepted`);
  expect(result.code).toBe("INVALID_PCB_BOARD_SETTINGS");
  return "detail" in result ? String(result.detail) : "";
}

const SQUARE = [
  { x: -5, y: -5 },
  { x: 5, y: -5 },
  { x: 5, y: 5 },
  { x: -5, y: 5 },
];

const INNER_TRACK: DesignerCommand = {
  type: "pcb_add_trace",
  layer: "In1.Cu",
  pointsNm: [{ x: -4_000_000, y: 0 }, { x: 4_000_000, y: 0 }],
  widthMm: 0.25,
  netId: null,
  netClassId: "default",
  segmentMode: "manhattan-90",
};

const via = (x: number, span: Partial<DesignerPcbAddViaCommand> = {}): DesignerCommand => ({
  type: "pcb_add_via",
  centerMm: { x, y: 0 },
  netId: null,
  netClassId: "default",
  ...span,
});

describe("pcb_set_board_settings", () => {
  test("sets every setting over HTTP, keeps the size, and undoes and redoes as one step", async () => {
    const designId = await newDesign();
    const before = await board(designId);
    const response = await postCommand(server, designId, {
      ...envelope(designId, 0, { type: "pcb_set_board_settings" }),
      command: {
        type: "pcb_set_board_settings",
        layerCount: 4,
        fabricator: "jlcpcb_4l",
        solderMaskExpansionMm: 0.05,
        solderPasteExpansionMm: -0.02,
        tracePresets: [0.15, 0.3],
      },
    });
    expect(response.status).toBe(200);

    const settings = {
      layerCount: 4,
      fabricator: "jlcpcb_4l",
      solderMaskExpansionMm: 0.05,
      solderPasteExpansionMm: -0.02,
      tracePresets: [0.15, 0.3],
    };
    const after = await board(designId);
    expect(after).toMatchObject(settings);
    expect(after.outline).toEqual(before.outline);
    // The preset only chooses what DRC warns against.
    expect(after.designRules).toEqual(before.designRules);
    expect(after.visibleLayers).toEqual([...before.visibleLayers, "In1.Cu", "In2.Cu"]);

    await sdk.undo(designId, TEST_SESSION);
    const undone = await board(designId);
    for (const key of Object.keys(settings) as (keyof typeof settings)[]) {
      expect(undone[key]).toEqual(before[key]);
    }
    await sdk.redo(designId, TEST_SESSION);
    expect(await board(designId)).toMatchObject(settings);
  });

  test("an undo that takes the active layer away falls back to F.Cu", async () => {
    const designId = await newDesign();
    await dispatchOk(sdk, designId, { type: "pcb_set_board_settings", layerCount: 4 });
    await dispatchOk(sdk, designId, { type: "pcb_set_active_layer", layer: "In1.Cu" });
    expect((await board(designId)).activeLayer).toBe("In1.Cu");
    await sdk.undo(designId, TEST_SESSION);
    if ((await board(designId)).layerCount === 4) await sdk.undo(designId, TEST_SESSION);
    expect(await board(designId)).toMatchObject({ layerCount: 2, activeLayer: "F.Cu" });
  });

  test("refuses values that cannot be stored", async () => {
    const designId = await newDesign();
    const set = (fields: Record<string, unknown>) =>
      refusal(designId, { type: "pcb_set_board_settings", ...fields } as DesignerCommand);
    expect(await set({})).toContain("no board setting");
    expect(await set({ widthMm: 50 })).toContain("given together");
    expect(await set({ centerMm: { x: 1, y: 1 } })).toContain("given together");
    expect(await set({ layerCount: 3 })).toContain("even number from 2 to 32 (got 3)");
    expect(await set({ layerCount: 34 })).toContain("got 34");
    expect(await set({ fabricator: "acme" })).toContain("jlcpcb_2l");
    expect(await set({ fabricator: "toString" })).toContain("got toString");
    expect(await set({ solderMaskExpansionMm: Number.NaN })).toContain("got NaN");
    expect(await set({ solderMaskExpansionMm: 50 })).toContain("the solder mask expansion must be from -1 to 1 mm (got 50)");
    expect(await set({ solderPasteExpansionMm: -5 })).toContain("the solder paste expansion must be from -1 to 1 mm (got -5)");
    expect(await set({ tracePresets: [] })).toContain("at least one");
    expect(await set({ tracePresets: [0.2, 0] })).toContain("positive");
  });

  test("a wrong type over HTTP is a 400, not a dropped field", async () => {
    const designId = await newDesign();
    for (const fields of [{ layerCount: "4" }, { fabricator: 4 }, { tracePresets: [0.2, "x"] }, { tracePresets: 0.2 }]) {
      const response = await postCommand(server, designId, {
        ...envelope(designId, 0, { type: "pcb_set_board_settings" }),
        command: { type: "pcb_set_board_settings", ...fields },
      });
      expect(response.status).toBe(400);
    }
  });

  test("refuses to drop a layer with anything on it, and names what is there", async () => {
    const designId = await newDesign();
    await dispatchOk(sdk, designId, { type: "pcb_set_board_settings", layerCount: 4 });
    const track = await dispatchOk(sdk, designId, INNER_TRACK);
    const blindVia = await dispatchOk(
      sdk, designId, via(10, { fromLayer: "F.Cu", toLayer: "In1.Cu", viaType: "blind" }),
    );
    const zone = await dispatchOk(sdk, designId, {
      type: "pcb_add_zone",
      layer: "In2.Cu",
      net: { netId: null, netName: null },
      region: { kind: "polygon", pointsMm: SQUARE },
      enabled: false,
    });
    const keepout = await dispatchOk(sdk, designId, {
      type: "pcb_add_keepout",
      layers: ["F.Cu", "In2.Cu"],
      pointsMm: SQUARE,
      restrictions: { tracks: false, vias: true, pads: false, copperPour: false, footprints: false },
    });
    const pad = await dispatchOk(sdk, designId, {
      type: "pcb_add_free_pad",
      centerMm: { x: 15, y: 0 },
      rotationDeg: 0,
      padType: "smd",
      shape: "rect",
      widthMm: 1,
      heightMm: 1,
      layer: "In2.Cu",
    });

    const drop: DesignerCommand = { type: "pcb_set_board_settings", layerCount: 2 };
    const reason = await refusal(designId, drop);
    expect(reason).toContain("In1.Cu carries 1 track, 1 via ending there");
    expect(reason).toContain("In2.Cu carries 1 zone, 1 keepout, 1 free pad");

    // Growing keeps every layer, so it is always possible.
    await dispatchOk(sdk, designId, { type: "pcb_set_board_settings", layerCount: 6 });
    await dispatchOk(sdk, designId, { type: "pcb_set_board_settings", layerCount: 4 });

    await dispatchOk(sdk, designId, { type: "pcb_delete_trace", traceId: track.createdEntityId! });
    await dispatchOk(sdk, designId, { type: "pcb_delete_via", viaId: blindVia.createdEntityId! });
    await dispatchOk(sdk, designId, { type: "pcb_delete_zone", zoneId: zone.createdEntityId! });
    await dispatchOk(sdk, designId, { type: "pcb_delete_keepout", keepoutId: keepout.createdEntityId! });
    expect(await refusal(designId, drop)).toContain("In2.Cu carries 1 free pad");
    await dispatchOk(sdk, designId, { type: "pcb_delete_free_pad", freePadId: pad.createdEntityId! });
    await dispatchOk(sdk, designId, drop);
    expect((await board(designId)).layerCount).toBe(2);
  });

  test("a through via does not hold a layer, a microvia across the board does", async () => {
    const designId = await newDesign();
    await dispatchOk(sdk, designId, { type: "pcb_set_board_settings", layerCount: 4 });
    await dispatchOk(sdk, designId, via(0));
    await dispatchOk(sdk, designId, { type: "pcb_set_board_settings", layerCount: 2 });
    await dispatchOk(sdk, designId, via(5, { fromLayer: "F.Cu", toLayer: "B.Cu", viaType: "micro" }));
    expect(await refusal(designId, { type: "pcb_set_board_settings", layerCount: 4 })).toContain(
      "1 via (micro F.Cu to B.Cu) cannot exist on 4 copper layers",
    );
  });

  test("a surface pad on an inner layer holds it, by reference", async () => {
    const designId = await newDesign();
    await placeCapacitors(sdk, designId, await importCapacitorComponent(server), 1);
    const { placements } = (await sdk.getPcbProjection(designId))!;
    const contents = { traces: [], vias: [], freePads: [], zones: [], keepouts: [], placements };
    expect(layerCountChangeProblem(contents, 4, 2)).toBeNull();
    const [part] = structuredClone(placements);
    Object.assign(placementPads(part!)[0]!, { layer: "In2.Cu" });
    expect(layerCountChangeProblem({ ...contents, placements: [part!] }, 4, 2)).toContain(
      `In2.Cu carries pads of ${part!.reference}`,
    );
  });

  test("a batch judges the layer change on what the commands before it left", async () => {
    const designId = await newDesign();
    await dispatchOk(sdk, designId, { type: "pcb_set_board_settings", layerCount: 4 });
    const track = await dispatchOk(sdk, designId, INNER_TRACK);
    const drop = { type: "pcb_set_board_settings", layerCount: 2 } as const;
    const remove = { type: "pcb_delete_trace", traceId: track.createdEntityId! } as const;
    const refused = await sdk.dispatchCommand(designId, envelope(designId, 2, {
      type: "batch_commands", commands: [drop, remove],
    }));
    expect(refused.ok).toBe(false);
    expect((await sdk.getPcbProjection(designId))!.traces).toHaveLength(1);
    await dispatchOk(sdk, designId, { type: "batch_commands", commands: [remove, drop] });
    expect((await board(designId)).layerCount).toBe(2);
    await sdk.undo(designId, TEST_SESSION);
    const back = (await sdk.getPcbProjection(designId))!;
    expect(back.board.layerCount).toBe(4);
    expect(back.traces).toHaveLength(1);
  });
});
