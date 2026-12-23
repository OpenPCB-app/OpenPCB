// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type {
  DesignerCommand,
  DesignerDispatchResult,
  DesignerPcbProjection,
  PcbCopperLayerId,
} from "../../../../sdks";
import { planDelete } from "./pcb-delete-selection";
import { usePcbWorkspace } from "./usePcbWorkspace";

const board = {
  designId: "a",
  revision: 1,
  netNames: {},
  traces: [{ id: "t1" }, { id: "t2" }],
  vias: [{ id: "v1" }],
  freeHoles: [
    { id: "h1", lockedAt: null },
    { id: "h-locked", lockedAt: "2026-01-01" },
  ],
  freePads: [{ id: "p1", lockedAt: null }],
  overlayTexts: [{ id: "x1", lockedAt: null }],
  zones: [
    { id: "z1", layer: "F.Cu", lockedAt: null, region: { kind: "polygon" } },
    { id: "z-board", layer: "F.Cu", lockedAt: null, region: { kind: "board" } },
    { id: "z-hidden", layer: "B.Cu", lockedAt: null, region: { kind: "polygon" } },
  ],
  keepouts: [
    { id: "k1", layers: ["F.Cu"], lockedAt: null },
    { id: "k-locked", layers: ["F.Cu"], lockedAt: "2026-01-01" },
  ],
  placements: [{ id: "r1", reference: "R1" }],
  board: { activeLayer: "F.Cu", visibleLayers: ["F.Cu"] },
} as unknown as DesignerPcbProjection;

const api = vi.hoisted(() => ({
  getPcbProjection: vi.fn(),
  getHistory: vi.fn(),
}));
vi.mock("../api", () => ({ createDesignerApi: () => api }));
vi.mock("../../../../shared/drc/drc-context", () => ({
  buildDrcItems: () => null,
}));

const onlyTop = (layer: PcbCopperLayerId) => layer === "F.Cu";
const everything = {
  placementIds: new Set(["r1"]),
  traceIds: new Set(["t1", "t2"]),
  viaIds: new Set(["v1"]),
  freeHoleIds: new Set(["h1", "h-locked"]),
  freePadIds: new Set(["p1"]),
  overlayTextIds: new Set(["x1"]),
  zoneIds: new Set(["z1", "z-board", "z-hidden"]),
  keepoutIds: new Set(["k1", "k-locked"]),
};

it("deletes a mixed selection with one command and shows a refusal", async () => {
  api.getPcbProjection.mockResolvedValue(board);
  api.getHistory.mockResolvedValue({ canUndo: false, canRedo: false });
  const dispatch = vi.fn<(c: DesignerCommand) => Promise<DesignerDispatchResult>>();
  let workspace!: ReturnType<typeof usePcbWorkspace>;
  function Host() {
    workspace = usePcbWorkspace({
      backendURL: "http://127.0.0.1:1",
      moduleId: "designer",
      designId: "a",
      dispatchCommand: dispatch,
    } as Parameters<typeof usePcbWorkspace>[0]);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Host />));

  const { commands } = planDelete(everything, board, onlyTop);
  dispatch.mockResolvedValue({ ok: true, revision: 2, createdEntityId: null });
  let done: boolean | undefined;
  await act(async () => {
    done = await workspace.deleteItems(commands);
  });
  expect(done).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0]![0]).toEqual({
    type: "batch_commands",
    commands: [
      { type: "pcb_delete_trace", traceId: "t1" },
      { type: "pcb_delete_trace", traceId: "t2" },
      { type: "pcb_delete_via", viaId: "v1" },
      { type: "pcb_delete_free_hole", freeHoleId: "h1" },
      { type: "pcb_delete_free_pad", freePadId: "p1" },
      { type: "pcb_delete_overlay_text", overlayTextId: "x1" },
      { type: "pcb_delete_zone", zoneId: "z1" },
      { type: "pcb_delete_keepout", keepoutId: "k1" },
    ],
  });

  dispatch.mockResolvedValue({
    ok: false,
    code: "INVALID_COMMAND",
    detail: "that item is gone",
  } as unknown as DesignerDispatchResult);
  await act(async () => {
    done = await workspace.deleteItems(commands);
  });
  expect(done).toBe(false);
  expect(workspace.error).toBe("Delete rejected: that item is gone");
  await act(async () => root.unmount());
});

it("keeps footprints and locked rows and says what to do about them", () => {
  expect(planDelete(everything, board, onlyTop).notice).toBe(
    "Delete R1 in the schematic · 2 items are locked. Unlock them to delete them",
  );
  expect(planDelete({ traceIds: new Set(["t1"]) }, board, onlyTop)).toEqual({
    commands: [{ type: "pcb_delete_trace", traceId: "t1" }],
    notice: null,
  });
});
