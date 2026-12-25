import { describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import type {
  DesignerCommandEnvelope,
  DesignerPcbUpdateFreePadCommand,
  DesignerSDK,
} from "../../../sdks";
import { MODULE_SDK_TOKENS } from "../../../sdks";
import {
  getSharedSqlite,
  resetSharedSqliteForTesting,
} from "../db/sqlite-client";
import { DiagnosticsStore } from "../diagnostics/diagnostics-store";
import { createHttpServer } from "../http/create-http-server";
import { ModuleRuntime } from "../modules/module-loader";
import { ModuleRouterRegistry } from "../router/module-registry";
import { dispatchOk } from "./helpers/designer-runtime";

function isolateTestDb(label: string): void {
  resetSharedSqliteForTesting();
  process.env.OPENPCB_DB_PATH = path.join(
    os.tmpdir(),
    `${label}-${Date.now()}-${crypto.randomUUID()}.sqlite`,
  );
}

async function createRuntime() {
  const repoRoot = path.resolve(import.meta.dir, "../../..");
  const moduleRegistry = new ModuleRouterRegistry();
  const moduleRuntime = new ModuleRuntime({
    moduleRegistry,
    workspaceRoot: repoRoot,
  });
  await moduleRuntime.bootstrap();
  const server = createHttpServer({
    diagnosticsStore: new DiagnosticsStore(),
    moduleRegistry,
    moduleRuntime,
  });
  return { moduleRuntime, server };
}

function envelope(
  designId: string,
  commandId: string,
  sessionId: string,
  baseRevision: number | null,
  command: DesignerCommandEnvelope["command"],
): DesignerCommandEnvelope {
  return {
    commandId,
    sessionId,
    aggregateId: designId,
    baseRevision,
    issuedAt: Date.now(),
    command,
  };
}

const SESSION = "free-pads-session";

describe("designer PCB free pads + manual vias (F5)", () => {
  test("add SMD free pad surfaces in projection", async () => {
    isolateTestDb("free-pad-smd");
    const { moduleRuntime } = await createRuntime();
    const sdk = moduleRuntime
      .getSdkRegistry()
      .resolve<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
    const design = await sdk.createDesign({ name: "Free pad SMD" });
    const result = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-1", SESSION, 0, {
        type: "pcb_add_free_pad",
        centerMm: { x: 10, y: 5 },
        rotationDeg: 0,
        padType: "smd",
        shape: "rect",
        widthMm: 1.2,
        heightMm: 0.6,
        layer: "F.Cu",
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const proj = await sdk.getPcbProjection(design.id);
    expect(proj?.freePads).toHaveLength(1);
    expect(proj?.freePads[0]).toMatchObject({
      centerMm: { x: 10, y: 5 },
      padType: "smd",
      shape: "rect",
      drillMm: null,
    });
  });

  test("STD plated through-pad requires drillMm", async () => {
    isolateTestDb("free-pad-std-drill");
    const { moduleRuntime } = await createRuntime();
    const sdk = moduleRuntime
      .getSdkRegistry()
      .resolve<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
    const design = await sdk.createDesign({ name: "Free pad STD" });
    const bad = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-bad", SESSION, 0, {
        type: "pcb_add_free_pad",
        centerMm: { x: 0, y: 0 },
        rotationDeg: 0,
        padType: "std",
        shape: "circle",
        widthMm: 1.8,
        heightMm: 1.8,
        layer: "F.Cu",
      }),
    );
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.code).toBe("INVALID_PCB_FREE_PAD");

    const good = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-good", SESSION, 0, {
        type: "pcb_add_free_pad",
        centerMm: { x: 0, y: 0 },
        rotationDeg: 0,
        padType: "std",
        shape: "circle",
        widthMm: 1.8,
        heightMm: 1.8,
        drillMm: 0.9,
        layer: "F.Cu",
      }),
    );
    expect(good.ok).toBe(true);
    const proj = await sdk.getPcbProjection(design.id);
    expect(proj?.freePads[0]?.drillMm).toBe(0.9);
  });

  test("drill larger than pad rejected", async () => {
    isolateTestDb("free-pad-drill-too-big");
    const { moduleRuntime } = await createRuntime();
    const sdk = moduleRuntime
      .getSdkRegistry()
      .resolve<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
    const design = await sdk.createDesign({ name: "Drill too big" });
    const result = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-1", SESSION, 0, {
        type: "pcb_add_free_pad",
        centerMm: { x: 0, y: 0 },
        rotationDeg: 0,
        padType: "hole",
        shape: "circle",
        widthMm: 1.0,
        heightMm: 1.0,
        drillMm: 2.0,
        layer: "F.Cu",
      }),
    );
    expect(result.ok).toBe(false);
  });

  test("update free pad net assignment", async () => {
    isolateTestDb("free-pad-net");
    const { moduleRuntime } = await createRuntime();
    const sdk = moduleRuntime
      .getSdkRegistry()
      .resolve<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
    const design = await sdk.createDesign({ name: "Net assign" });
    const add = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-add", SESSION, 0, {
        type: "pcb_add_free_pad",
        centerMm: { x: 0, y: 0 },
        rotationDeg: 0,
        padType: "smd",
        shape: "rect",
        widthMm: 1,
        heightMm: 1,
        layer: "F.Cu",
        netId: null,
      }),
    );
    expect(add.ok).toBe(true);
    if (!add.ok) return;
    const named = await dispatchOk(sdk, design.id, {
      type: "upsert_label", text: "VCC", positionNm: { x: 0, y: 0 },
    });
    const netId = (await sdk.getSchematicProjection(design.id))!.nets.find((net) => net.labelIds.includes(named.createdEntityId!))!.id;
    const proj1 = await sdk.getPcbProjection(design.id);
    const upd = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-upd", SESSION, proj1!.revision, {
        type: "pcb_update_free_pad",
        freePadId: add.createdEntityId!,
        netId,
      }),
    );
    expect(upd.ok).toBe(true);
    const proj2 = await sdk.getPcbProjection(design.id);
    expect(proj2?.freePads[0]?.netId).toBe(netId);
  });

  test("a `circle` free pad is persisted as a DISC (contract 10 §7)", async () => {
    // An unequal `circle` used to be judged as an ellipse RING by DRC and
    // flashed as `widthMm` by the Gerber — two answers to one question. The
    // invariant has to hold on the PERSISTED row, on add AND on update.
    isolateTestDb("free-pad-circle-disc");
    const { moduleRuntime } = await createRuntime();
    const sdk = moduleRuntime
      .getSdkRegistry()
      .resolve<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
    const design = await sdk.createDesign({ name: "Disc" });
    const add = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-add", SESSION, 0, {
        type: "pcb_add_free_pad",
        centerMm: { x: 0, y: 0 },
        rotationDeg: 0,
        padType: "smd",
        shape: "circle",
        widthMm: 2,
        heightMm: 1,
        layer: "F.Cu",
      }),
    );
    expect(add.ok).toBe(true);
    if (!add.ok) return;
    const proj1 = await sdk.getPcbProjection(design.id);
    expect(proj1?.freePads[0]?.widthMm).toBe(2);
    expect(proj1?.freePads[0]?.heightMm).toBe(2);

    // Patching only the WIDTH must still collapse the height, because the
    // merged pad is what gets persisted.
    const widen = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-w", SESSION, proj1!.revision, {
        type: "pcb_update_free_pad",
        freePadId: add.createdEntityId!,
        widthMm: 3,
      }),
    );
    expect(widen.ok).toBe(true);
    const proj2 = await sdk.getPcbProjection(design.id);
    expect(proj2?.freePads[0]?.heightMm).toBe(3);

    // …and so must patching only the SHAPE of a pad that was a rectangle.
    const toRect = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-r", SESSION, proj2!.revision, {
        type: "pcb_update_free_pad",
        freePadId: add.createdEntityId!,
        shape: "rect",
        heightMm: 1,
      }),
    );
    expect(toRect.ok).toBe(true);
    const proj3 = await sdk.getPcbProjection(design.id);
    expect(proj3?.freePads[0]?.heightMm).toBe(1);
    const backToCircle = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-c", SESSION, proj3!.revision, {
        type: "pcb_update_free_pad",
        freePadId: add.createdEntityId!,
        shape: "circle",
      }),
    );
    expect(backToCircle.ok).toBe(true);
    const proj4 = await sdk.getPcbProjection(design.id);
    expect(proj4?.freePads[0]?.widthMm).toBe(3);
    expect(proj4?.freePads[0]?.heightMm).toBe(3);
  });

  test("editing a free pad keeps it to the rules of adding one", async () => {
    isolateTestDb("free-pad-edit-rules");
    const { moduleRuntime } = await createRuntime();
    const sdk = moduleRuntime
      .getSdkRegistry()
      .resolve<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
    const design = await sdk.createDesign({ name: "Edit rules" });
    const send = async (command: DesignerCommandEnvelope["command"]) => {
      const revision = (await sdk.getPcbProjection(design.id))!.revision;
      return sdk.dispatchCommand(
        design.id,
        envelope(design.id, crypto.randomUUID(), SESSION, revision, command),
      );
    };
    const newPad = {
      type: "pcb_add_free_pad",
      centerMm: { x: 0, y: 0 },
      rotationDeg: 0,
      padType: "smd",
      shape: "rect",
      widthMm: 2,
      heightMm: 2,
      layer: "F.Cu",
    } as const;
    expect(await send({ ...newPad, layer: "In5.Cu" })).toMatchObject({
      ok: false,
      detail: "this board has 2 copper layers and no In5.Cu",
    });
    for (const padType of ["smd", "conn"] as const) {
      expect(await send({ ...newPad, padType, drillMm: 1 })).toMatchObject({
        ok: false,
        code: "INVALID_PCB_FREE_PAD",
        detail: "only a through-hole pad or a hole has a drill",
      });
    }
    const added = await send(newPad);
    if (!added.ok) throw new Error(added.code);
    const freePadId = added.createdEntityId!;
    const pad = async () => (await sdk.getPcbProjection(design.id))!.freePads[0]!;
    const edit = (patch: Partial<DesignerPcbUpdateFreePadCommand>) =>
      send({ type: "pcb_update_free_pad", freePadId, ...patch });
    const refused = async (patch: Partial<DesignerPcbUpdateFreePadCommand>, detail: string) => {
      const before = await pad();
      expect(await edit(patch)).toMatchObject({
        ok: false,
        code: "INVALID_PCB_FREE_PAD",
        detail,
      });
      expect(await pad()).toEqual(before);
    };

    await refused({ padType: "std" }, "a through-hole pad needs a drill size");
    await refused({ drillMm: 1 }, "only a through-hole pad or a hole has a drill");
    await refused({ layer: "In5.Cu" }, "this board has 2 copper layers and no In5.Cu");
    expect((await edit({ padType: "std", drillMm: 1 })).ok).toBe(true);
    await refused({ drillMm: null }, "a through-hole pad needs a drill size");
    await refused({ drillMm: 5 }, "the drill must be smaller than the pad");
    await refused({ widthMm: 0.8 }, "the drill must be smaller than the pad");
    expect((await edit({ padType: "smd" })).ok).toBe(true);
    expect(await pad()).toMatchObject({ padType: "smd", drillMm: null, drillSlot: null });

    const store = (assignments: string) =>
      getSharedSqlite()
        .query(`update designer_pcb_entities set payload_json = json_set(payload_json, ${assignments}) where id = ?`)
        .run(freePadId);
    // A stored test point with a probe hole keeps the hole when it is moved.
    store("'$.drillMm', 0.5");
    expect((await edit({ centerMm: { x: 1, y: 0 } })).ok).toBe(true);
    expect(await pad()).toMatchObject({ padType: "smd", drillMm: 0.5, centerMm: { x: 1, y: 0 } });

    // A pad stored before the rules can still be moved, and mended.
    store("'$.drillMm', null, '$.padType', 'std', '$.layer', 'In5.Cu'");
    expect(await pad()).toMatchObject({ padType: "std", drillMm: null });
    expect((await edit({ centerMm: { x: 3, y: 0 } })).ok).toBe(true);
    expect((await edit({ drillMm: 1 })).ok).toBe(true);
    expect((await edit({ layer: "B.Cu" })).ok).toBe(true);
    expect(await pad()).toMatchObject({ drillMm: 1, layer: "B.Cu", centerMm: { x: 3, y: 0 } });
  });

  test("delete free pad removes from projection", async () => {
    isolateTestDb("free-pad-delete");
    const { moduleRuntime } = await createRuntime();
    const sdk = moduleRuntime
      .getSdkRegistry()
      .resolve<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
    const design = await sdk.createDesign({ name: "Delete" });
    const add = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-add", SESSION, 0, {
        type: "pcb_add_free_pad",
        centerMm: { x: 0, y: 0 },
        rotationDeg: 0,
        padType: "smd",
        shape: "rect",
        widthMm: 1,
        heightMm: 1,
        layer: "F.Cu",
      }),
    );
    expect(add.ok).toBe(true);
    if (!add.ok) return;
    let proj = await sdk.getPcbProjection(design.id);
    await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-del", SESSION, proj!.revision, {
        type: "pcb_delete_free_pad",
        freePadId: add.createdEntityId!,
      }),
    );
    proj = await sdk.getPcbProjection(design.id);
    expect(proj?.freePads).toEqual([]);
  });

  test("undo restores free pad add (history wiring)", async () => {
    isolateTestDb("free-pad-undo");
    const { moduleRuntime } = await createRuntime();
    const sdk = moduleRuntime
      .getSdkRegistry()
      .resolve<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
    const design = await sdk.createDesign({ name: "Undo pad" });
    const add = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-add", SESSION, 0, {
        type: "pcb_add_free_pad",
        centerMm: { x: 3, y: 2 },
        rotationDeg: 0,
        padType: "smd",
        shape: "rect",
        widthMm: 1,
        heightMm: 1,
        layer: "F.Cu",
      }),
    );
    expect(add.ok).toBe(true);
    expect((await sdk.getPcbProjection(design.id))?.freePads).toHaveLength(1);
    expect((await sdk.undo(design.id, SESSION)).ok).toBe(true);
    expect((await sdk.getPcbProjection(design.id))?.freePads).toHaveLength(0);
    expect((await sdk.redo(design.id, SESSION)).ok).toBe(true);
    expect((await sdk.getPcbProjection(design.id))?.freePads).toHaveLength(1);
  });

  test("manual via tagged provenance=manual", async () => {
    isolateTestDb("manual-via");
    const { moduleRuntime } = await createRuntime();
    const sdk = moduleRuntime
      .getSdkRegistry()
      .resolve<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
    const design = await sdk.createDesign({ name: "Manual via" });
    const proj0 = await sdk.getPcbProjection(design.id);
    const netClassId = proj0!.board.netClasses[0]!.id;
    const result = await sdk.dispatchCommand(
      design.id,
      envelope(design.id, "cmd-1", SESSION, 0, {
        type: "pcb_add_manual_via",
        centerMm: { x: 15, y: 12 },
        netId: null,
        netClassId,
      }),
    );
    expect(result.ok).toBe(true);
    const proj = await sdk.getPcbProjection(design.id);
    expect(proj?.vias).toHaveLength(1);
    expect(proj?.vias[0]?.provenance).toBe("manual");
  });
});
