/**
 * An export says what is known about the DRC of exactly this board: the JSON,
 * summary and ZIP responses, and the manifest other modules read.
 */
import { afterAll, describe, expect, test } from "bun:test";
import type { DesignerSDK, DesignerStoredDrcState } from "../../../sdks";
import { disposeDrcWorker } from "../../../shared/drc/worker/drc-worker-client";
import {
  bootDesignerRuntime,
  dispatchOk,
  importCapacitorComponent,
  placeCapacitors,
  type TestServer,
} from "./helpers/designer-runtime";

afterAll(() => disposeDrcWorker());

const OUTLINE = {
  type: "pcb_set_board_outline",
  outline: { kind: "rect", widthMm: 60, heightMm: 40, centerMm: { x: 0, y: 0 } },
} as const;

function exportAs(server: TestServer, designId: string, format: string) {
  return server.fetch(
    new Request(
      `http://localhost/api/modules/designer/designs/${designId}/exports/gerber?format=${format}`,
      { method: "POST" },
    ),
  );
}

/** The state from every way to export; they have to agree. */
async function exportedDrc(
  sdk: DesignerSDK,
  server: TestServer,
  designId: string,
): Promise<DesignerStoredDrcState> {
  const manifest = (await sdk.getManufacturingExportSummary(designId))!;
  for (const format of ["json", "summary"]) {
    const response = await exportAs(server, designId, format);
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as { data: { drc: unknown } };
    expect(data.drc).toEqual(manifest.drc);
  }
  const zip = await exportAs(server, designId, "zip");
  expect(zip.headers.get("X-OpenPCB-DRC")).toBe(manifest.drc.state);
  return manifest.drc;
}

describe("the DRC state of a manufacturing export", () => {
  test("not run, passed, stale after an edit, passed after the next run", async () => {
    const { sdk, server } = await bootDesignerRuntime("export-drc-pass");
    const design = await sdk.createDesign({ name: "Checked" });
    await dispatchOk(sdk, design.id, OUTLINE);
    const state = async () => (await exportedDrc(sdk, server, design.id)).state;

    expect(await exportedDrc(sdk, server, design.id)).toEqual({ state: "not_run" });
    await sdk.runDrc(design.id);
    expect(await state()).toBe("passed");

    await dispatchOk(sdk, design.id, {
      type: "pcb_add_free_hole",
      centerMm: { x: 0, y: 0 },
      drillMm: 3,
    });
    expect(await state()).toBe("stale");
    await sdk.runDrc(design.id);
    expect(await state()).toBe("passed");
  });

  test("a change of the rules makes it stale", async () => {
    const { sdk, server } = await bootDesignerRuntime("export-drc-rules");
    const design = await sdk.createDesign({ name: "Rules" });
    await dispatchOk(sdk, design.id, OUTLINE);
    await sdk.runDrc(design.id);
    const rules = (await sdk.getPcbProjection(design.id))!.board.designRules;
    await dispatchOk(sdk, design.id, {
      type: "pcb_set_design_rules",
      designRules: { ...rules, minimums: { ...rules.minimums, drillSizeMm: 0.5 } },
    });
    expect((await exportedDrc(sdk, server, design.id)).state).toBe("stale");
  });

  test("a wire that leaves two pads unconnected makes it stale", async () => {
    const { sdk, server } = await bootDesignerRuntime("export-drc-wire");
    const design = await sdk.createDesign({ name: "Unrouted" });
    await dispatchOk(sdk, design.id, OUTLINE);
    const componentId = await importCapacitorComponent(server);
    await placeCapacitors(sdk, design.id, componentId, 2);
    const { placements } = (await sdk.getPcbProjection(design.id))!;
    for (const [i, placement] of placements.entries()) {
      await dispatchOk(sdk, design.id, {
        type: "pcb_move_placement",
        placementId: placement.id,
        positionMm: { x: i * 20 - 10, y: 0 },
      });
    }
    await sdk.runDrc(design.id);
    expect((await exportedDrc(sdk, server, design.id)).state).toBe("passed");

    const { parts } = (await sdk.getSchematicProjection(design.id))!;
    await dispatchOk(sdk, design.id, {
      type: "create_wire",
      sourcePinId: parts[0]!.pins[0]!.id,
      targetPinId: parts[1]!.pins[0]!.id,
    });
    expect((await exportedDrc(sdk, server, design.id)).state).toBe("stale");
    const report = (await sdk.runDrc(design.id))!;
    expect(report.countsByCode.UNCONNECTED_NET).toBe(1);
    expect((await exportedDrc(sdk, server, design.id)).state).toBe("failed");
  });

  test("another net on a track makes it stale", async () => {
    const { sdk, server } = await bootDesignerRuntime("export-drc-net");
    const design = await sdk.createDesign({ name: "Net" });
    await dispatchOk(sdk, design.id, OUTLINE);
    await dispatchOk(sdk, design.id, {
      type: "upsert_label",
      text: "SIG",
      positionNm: { x: 0, y: 0 },
    });
    const traceId = await dispatchOk(sdk, design.id, {
      type: "pcb_add_trace",
      layer: "F.Cu",
      widthMm: 0.25,
      netId: null,
      netClassId: "default",
      segmentMode: "manhattan-90",
      pointsNm: [
        { x: 0, y: 0 },
        { x: 5_000_000, y: 0 },
      ],
    }).then((result) => result.createdEntityId!);
    await sdk.runDrc(design.id);
    expect((await exportedDrc(sdk, server, design.id)).state).toBe("passed");

    const [net] = (await sdk.getSchematicProjection(design.id))!.nets;
    await dispatchOk(sdk, design.id, {
      type: "pcb_update_trace",
      traceId,
      netId: net!.id,
    });
    expect((await exportedDrc(sdk, server, design.id)).state).toBe("stale");
  });

  test("failed, with the counts", async () => {
    const { sdk, server } = await bootDesignerRuntime("export-drc-fail");
    const design = await sdk.createDesign({ name: "Off board" });
    await dispatchOk(sdk, design.id, OUTLINE);
    const componentId = await importCapacitorComponent(server);
    await placeCapacitors(sdk, design.id, componentId, 1);
    const [placement] = (await sdk.getPcbProjection(design.id))!.placements;
    await dispatchOk(sdk, design.id, {
      type: "pcb_move_placement",
      placementId: placement!.id,
      positionMm: { x: 200, y: 0 },
    });
    const report = (await sdk.runDrc(design.id))!;
    expect(report.summary.errors).toBeGreaterThan(0);
    expect(await exportedDrc(sdk, server, design.id)).toMatchObject({
      state: "failed",
      errors: report.summary.errors,
      warnings: report.summary.warnings,
    });
  });
});
