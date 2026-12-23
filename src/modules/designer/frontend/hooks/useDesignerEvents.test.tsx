// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  DesignerDesignSummary,
  DesignerDispatchResult,
  DesignerPcbProjection,
  DesignerSchematicProjection,
} from "../../../../sdks";
import { getDesignerCommandCoordinator } from "../lib/command-coordinator";
import { usePcbWorkspace } from "../pcb/usePcbWorkspace";
import { usePcbViewStore } from "../pcb/pcb-view-store";
import { useDesignerEvents } from "./useDesignerEvents";
import { useDesignerWorkspace } from "./useDesignerWorkspace";

const api = vi.hoisted(() => ({
  listDesigns: vi.fn(),
  searchComponents: vi.fn(),
  getSchematicProjection: vi.fn(),
  getPcbProjection: vi.fn(),
  getHistory: vi.fn(),
  dispatch: vi.fn(),
  undo: vi.fn(),
  redo: vi.fn(),
}));
vi.mock("../api", () => ({ createDesignerApi: () => api }));
vi.mock("../../../../shared/drc/drc-context", () => ({ buildDrcItems: () => null }));

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
}

const MOVE = {
  type: "pcb_move_placement" as const,
  placementId: "u1",
  positionMm: { x: 1, y: 2 },
};
const LABEL = {
  type: "upsert_label" as const,
  text: "A",
  positionNm: { x: 0, y: 0 },
};

/** Revision of design "a" in the database. */
let head: number;
let history: { canUndo: boolean; canRedo: boolean; undoDepth: number; redoDepth: number };
let designs: string[];
let root: Root;
let backendCount = 0;
let backendURL: string | null;
let withPcb: boolean;
let workspace: ReturnType<typeof useDesignerWorkspace>;
let pcb: ReturnType<typeof usePcbWorkspace>;
let report: ReturnType<typeof useDesignerEvents>;
let onDeleted: ReturnType<typeof vi.fn<(isDeleted: (id: string) => boolean) => void>>;

const schematic = (designId: string, revision: number): DesignerSchematicProjection => ({
  designId, revision, parts: [], wires: [], labels: [], nets: [], primitives: [], junctions: [],
});
const board = (designId: string, revision: number) =>
  ({
    designId, revision, netNames: {}, traces: [], vias: [], zones: [], keepouts: [],
    placements: [], board: { activeLayer: "F.Cu", visibleLayers: ["F.Cu"] },
  }) as unknown as DesignerPcbProjection;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const ok = (revision: number): DesignerDispatchResult => ({ ok: true, revision, createdEntityId: null });
const conflict = (actual: number) =>
  ({ ok: false, code: "REVISION_CONFLICT", message: "", conflict: { expected: 15, actual } }) as DesignerDispatchResult;
const laneRevision = () => workspace.state.commandQueue?.revision;
const shown = () => [workspace.state.projection?.revision, pcb.projection?.revision, laneRevision()];
const stream = () => FakeEventSource.instances.at(-1)!;
const emit = (event: Record<string, unknown>) =>
  stream().onmessage!({ data: JSON.stringify(event) });
const changed = (revision: number, designId = "a") =>
  emit({ type: "design.changed", designId, revision });
const tick = (ms = 150) => act(async () => vi.advanceTimersByTimeAsync(ms));

function Pcb() {
  pcb = usePcbWorkspace({
    backendURL,
    moduleId: "designer",
    designId: workspace.state.selectedDesignId,
    commandRevision: workspace.state.commandQueue?.revision,
    dispatchCommand: workspace.actions.dispatchCommand,
    notifyExternalRevisionBump: workspace.actions.notifyExternalRevisionBump,
    registerLiveProjection: workspace.actions.registerLiveProjection,
    mayShowRevision: workspace.actions.mayShowRevision,
    runHistory: workspace.actions.runHistory,
  });
  return null;
}
function Editor() {
  workspace = useDesignerWorkspace({ backendURL, moduleId: "designer", initialDesignId: "a" });
  report = useDesignerEvents({
    backendURL,
    moduleId: "designer",
    selectedDesignId: workspace.state.selectedDesignId,
    actions: workspace.actions,
    onDeleted,
  });
  return withPcb ? <Pcb /> : null;
}
async function mount(options: { pcb?: boolean; url?: string | null } = {}) {
  withPcb = options.pcb ?? false;
  backendURL = options.url === undefined ? `http://127.0.0.1:${(backendCount += 1)}` : options.url;
  await act(async () => root.render(<Editor />));
  if (backendURL) {
    await act(async () => stream().onopen!());
    await tick();
  }
  vi.clearAllMocks();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  FakeEventSource.instances = [];
  vi.resetAllMocks();
  onDeleted = vi.fn();
  head = 15;
  designs = ["a", "b"];
  history = { canUndo: false, canRedo: false, undoDepth: 0, redoDepth: 0 };
  api.listDesigns.mockImplementation(async () =>
    designs.map((id) => ({ id, name: id, revision: id === "a" ? head : 40 }) as DesignerDesignSummary));
  api.searchComponents.mockResolvedValue([]);
  api.getSchematicProjection.mockImplementation(async (id: string) => schematic(id, id === "a" ? head : 40));
  api.getPcbProjection.mockImplementation(async (id: string) => board(id, id === "a" ? head : 40));
  api.getHistory.mockImplementation(async () => history);
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("opens one stream, and none without a backend URL", async () => {
  await mount();
  expect(FakeEventSource.instances.map((source) => source.url)).toEqual([
    `${backendURL}/api/modules/designer/events`,
  ]);
  await act(async () => root.unmount());
  expect(stream().close).toHaveBeenCalled();
  FakeEventSource.instances = [];
  root = createRoot(document.createElement("div"));
  await mount({ url: null });
  expect(FakeEventSource.instances).toHaveLength(0);
});

it("refreshes schematic, board and undo state from one burst of outside changes", async () => {
  await mount({ pcb: true });
  head = 18;
  history = { canUndo: true, canRedo: false, undoDepth: 3, redoDepth: 0 };
  await act(async () => {
    changed(16);
    changed(17);
    changed(18);
    report("a", 18);
  });
  await tick();
  expect(workspace.state.projection?.revision).toBe(18);
  expect(pcb.projection?.revision).toBe(18);
  expect(laneRevision()).toBe(18);
  expect(workspace.state.undoDepth).toBe(3);
  expect(pcb.canUndo).toBe(true);
  expect(workspace.state.designs.find((design) => design.id === "a")?.revision).toBe(18);
  expect(api.getSchematicProjection).toHaveBeenCalledTimes(1);
  expect(api.getPcbProjection).toHaveBeenCalledTimes(1);
  expect(api.listDesigns).toHaveBeenCalledTimes(1);

  await act(async () => report("a", 18));
  await tick();
  expect(api.getSchematicProjection).toHaveBeenCalledTimes(1);
  expect(api.getPcbProjection).toHaveBeenCalledTimes(1);
});

it("does not accept edits against a revision whose projection is not on screen", async () => {
  await mount({ pcb: true });
  const slowBoard = deferred<DesignerPcbProjection>();
  api.getPcbProjection.mockReturnValueOnce(slowBoard.promise);
  head = 16;
  await act(async () => changed(16));
  await tick();
  expect(api.getSchematicProjection).toHaveBeenCalledTimes(1);
  expect([workspace.state.projection?.revision, pcb.projection?.revision, laneRevision()]).toEqual([15, 15, 15]);
  await act(async () => slowBoard.resolve(board("a", 16)));
  expect([workspace.state.projection?.revision, pcb.projection?.revision, laneRevision()]).toEqual([16, 16, 16]);
  api.dispatch.mockResolvedValue(ok(17));
  await act(async () => workspace.actions.dispatchCommand(MOVE));
  expect(api.dispatch.mock.calls[0]![1].baseRevision).toBe(16);
});

it("builds edits on the older of two projections fetched around another change", async () => {
  await mount({ pcb: true });
  head = 17;
  api.getSchematicProjection.mockResolvedValueOnce(schematic("a", 16));
  await act(async () => changed(16));
  await tick();
  expect(laneRevision()).toBe(16);
  await act(async () => changed(17));
  await tick();
  expect([workspace.state.projection?.revision, pcb.projection?.revision, laneRevision()]).toEqual([17, 17, 17]);
});

it("ignores the echo of its own command, even when it beats the response", async () => {
  await mount();
  const response = deferred<DesignerDispatchResult>();
  api.dispatch.mockReturnValueOnce(response.promise);
  let edit!: Promise<DesignerDispatchResult>;
  await act(async () => {
    edit = workspace.actions.dispatchCommand(MOVE);
  });
  head = 16;
  await act(async () => changed(16));
  await tick(1_000);
  await act(async () => {
    response.resolve(ok(16));
    await edit;
  });
  await tick(1_000);
  expect(api.getSchematicProjection).not.toHaveBeenCalled();
  expect(api.listDesigns).not.toHaveBeenCalled();
});

it("still fetches the schematic when only the board had seen the outside change", async () => {
  await mount({ pcb: true });
  head = 16;
  await act(async () => pcb.refresh());
  expect(laneRevision()).toBe(16);
  api.dispatch.mockImplementation(async () => ok((head += 1)));
  await act(async () => workspace.actions.dispatchCommand(MOVE));
  await act(async () => {
    changed(16);
    changed(17);
  });
  await tick();
  expect(workspace.state.projection?.revision).toBe(17);
});

it("keeps an in-flight edit that lost the race, then shows the new design", async () => {
  await mount({ pcb: true });
  const response = deferred<DesignerDispatchResult>();
  api.dispatch.mockReturnValueOnce(response.promise);
  let first!: Promise<unknown>;
  let queued!: Promise<unknown>;
  await act(async () => {
    first = workspace.actions.dispatchCommand(MOVE).catch(() => undefined);
    queued = workspace.actions.dispatchCommand(LABEL).catch(() => undefined);
  });
  head = 16;
  await act(async () => changed(16));
  await tick(5_000);
  expect(api.getSchematicProjection).not.toHaveBeenCalled();
  expect(laneRevision()).toBe(15);

  await act(async () => {
    response.resolve({ ok: false, code: "REVISION_CONFLICT", message: "", conflict: { expected: 15, actual: 16 } } as DesignerDispatchResult);
    await Promise.all([first, queued]);
  });
  await tick();
  expect(workspace.state.commandQueue?.retained.map((item) => [item.state, item.input])).toEqual([
    ["conflicted", expect.objectContaining({ command: MOVE })],
    ["cancelled", expect.objectContaining({ command: LABEL })],
  ]);
  expect([workspace.state.projection?.revision, pcb.projection?.revision, laneRevision()]).toEqual([16, 16, 16]);

  api.dispatch.mockResolvedValue(ok(17));
  const retained = workspace.state.commandQueue!.retained[0]!.id;
  await act(async () => workspace.actions.reapplyRetainedCommand(retained));
  expect(api.dispatch.mock.lastCall![1]).toMatchObject({ baseRevision: 16, command: MOVE });
});

it("does not swap the geometry under an edit submitted while the refresh loads", async () => {
  await mount();
  const slow = deferred<DesignerSchematicProjection>();
  const response = deferred<DesignerDispatchResult>();
  api.getSchematicProjection.mockReturnValueOnce(slow.promise);
  api.dispatch.mockReturnValueOnce(response.promise);
  head = 16;
  await act(async () => changed(16));
  await tick();
  let edit!: Promise<unknown>;
  await act(async () => {
    edit = workspace.actions.dispatchCommand(MOVE).catch(() => undefined);
    slow.resolve(schematic("a", 16));
  });
  expect(workspace.state.projection?.revision).toBe(15);
  expect(api.dispatch.mock.calls[0]![1].baseRevision).toBe(15);
  await act(async () => {
    response.resolve({ ok: false, code: "REVISION_CONFLICT", message: "", conflict: { expected: 15, actual: 16 } } as DesignerDispatchResult);
    await edit;
  });
  await tick();
  expect(workspace.state.projection?.revision).toBe(16);
  expect(workspace.state.commandQueue?.retained).toHaveLength(1);
});

it("resyncs after a reconnect, without refetching a current design", async () => {
  await mount();
  await act(async () => stream().onerror!());
  await tick(1_000);
  await act(async () => stream().onopen!());
  await tick();
  expect(api.listDesigns).toHaveBeenCalledTimes(1);
  expect(api.getSchematicProjection).not.toHaveBeenCalled();

  await act(async () => stream().onerror!());
  head = 20;
  designs = ["a", "b", "c"];
  await tick(1_000);
  await act(async () => stream().onopen!());
  await tick();
  expect(workspace.state.projection?.revision).toBe(20);
  expect(workspace.state.designs).toHaveLength(3);
});

it("retries a failed refresh and keeps what is on screen meanwhile", async () => {
  await mount();
  head = 16;
  api.getSchematicProjection.mockRejectedValueOnce(new Error("network"));
  await act(async () => changed(16));
  await tick();
  expect([workspace.state.projection?.revision, laneRevision()]).toEqual([15, 15]);
  expect(workspace.state.error).toBeNull();
  expect(workspace.state.designs).toHaveLength(2);
  await tick(1_000);
  expect([workspace.state.projection?.revision, laneRevision()]).toEqual([16, 16]);
});

it("reports deleted designs and reads nothing for them", async () => {
  await mount();
  designs = ["b"];
  await act(async () => {
    changed(16);
    emit({ type: "design.deleted", designId: "a", revision: null });
  });
  await tick();
  expect(onDeleted).toHaveBeenCalledTimes(1);
  expect(["a", "b"].map(onDeleted.mock.calls[0]![0])).toEqual([true, false]);
  expect(api.getSchematicProjection).not.toHaveBeenCalled();
  expect(workspace.state.designs.map((design) => design.id)).toEqual(["b"]);
});

it("drops edits retained for a deleted design so they stop blocking unload", async () => {
  await mount();
  api.dispatch.mockRejectedValueOnce(new Error("gone"));
  await act(async () => workspace.actions.dispatchCommand(MOVE).catch(() => undefined));
  const { queue } = getDesignerCommandCoordinator(api as never, workspace.state.commandScope);
  expect(queue.hasUnsettledEdits()).toBe(true);
  await act(async () => workspace.actions.releaseDeletedDesign("a"));
  expect(queue.hasUnsettledEdits()).toBe(false);
});

it("leaves the geometry and the lane alone until an unfinished interaction ends", async () => {
  await mount({ pcb: true });
  let dragging = true;
  await act(async () => void workspace.actions.registerInteraction(() => dragging));
  head = 16;
  await act(async () => changed(16));
  await tick(3_000);
  expect(shown()).toEqual([15, 15, 15]);
  expect(api.getSchematicProjection).not.toHaveBeenCalled();
  // The rest of the live updates carry on, and a held refresh costs no requests.
  expect(api.listDesigns).toHaveBeenCalledTimes(1);
  expect(workspace.state.designs[0]?.revision).toBe(16);
  dragging = false;
  await tick();
  expect(shown()).toEqual([16, 16, 16]);
});

it("does not commit a refresh when an interaction started while it loaded", async () => {
  await mount({ pcb: true });
  let dragging = false;
  await act(async () => void workspace.actions.registerInteraction(() => dragging));
  const slow = deferred<DesignerSchematicProjection>();
  api.getSchematicProjection.mockReturnValueOnce(slow.promise);
  head = 16;
  await act(async () => changed(16));
  await tick();
  dragging = true;
  await act(async () => slow.resolve(schematic("a", 16)));
  await tick(1_000);
  expect(shown()).toEqual([15, 15, 15]);

  // The release goes out on what the user saw, so it conflicts instead of applying.
  api.dispatch.mockResolvedValueOnce(conflict(16));
  await act(async () => {
    dragging = false;
    await workspace.actions.dispatchCommand(MOVE).catch(() => undefined);
  });
  expect(api.dispatch.mock.calls[0]![1].baseRevision).toBe(15);
  await tick();
  expect(shown()).toEqual([16, 16, 16]);
  expect(workspace.state.commandQueue?.retained).toHaveLength(1);
});

it("stops asking an editor that has gone away", async () => {
  await mount({ pcb: true });
  let unregister!: () => void;
  await act(async () => {
    unregister = workspace.actions.registerInteraction(() => true);
  });
  head = 16;
  await act(async () => changed(16));
  await tick();
  expect(laneRevision()).toBe(15);
  unregister();
  await tick();
  expect(shown()).toEqual([16, 16, 16]);
});

it("still reports a deletion while an interaction is unfinished", async () => {
  await mount();
  await act(async () => void workspace.actions.registerInteraction(() => true));
  head = 16;
  await act(async () => changed(16));
  await tick();
  await act(async () => emit({ type: "design.deleted", designId: "a", revision: null }));
  await tick();
  expect(onDeleted.mock.calls[0]![0]("a")).toBe(true);
});

it("does not let the editors' own reloads bring an outside change under an interaction", async () => {
  await mount({ pcb: true });
  let dragging = true;
  await act(async () => void workspace.actions.registerInteraction(() => dragging));
  head = 16;
  await act(async () => {
    await workspace.actions.refreshProjection();
    await pcb.refresh();
    workspace.actions.notifyExternalRevisionBump("a", 16);
  });
  expect(shown()).toEqual([15, 15, 15]);
  dragging = false;
  await act(async () => changed(16));
  await tick();
  expect(shown()).toEqual([16, 16, 16]);
});

it("keeps nothing of a view change flushed after the design was deleted", async () => {
  await mount({ pcb: true });
  const { queue } = getDesignerCommandCoordinator(api as never, workspace.state.commandScope);
  api.dispatch.mockRejectedValue(new Error("gone"));
  await act(async () => usePcbViewStore.getState().toggleRatsnestVisible());
  await act(async () => workspace.actions.releaseDeletedDesign("a"));
  await act(async () => workspace.actions.selectDesign("b"));
  await tick(5_000);
  expect(api.dispatch.mock.calls.filter(([id]) => id === "a")).toEqual([]);
  expect(queue.hasUnsettledEdits()).toBe(false);
});

it("does not retain an edit that was in flight when its design was deleted", async () => {
  await mount();
  const { queue } = getDesignerCommandCoordinator(api as never, workspace.state.commandScope);
  const response = deferred<DesignerDispatchResult>();
  api.dispatch.mockReturnValueOnce(response.promise);
  await act(async () => {
    const edit = workspace.actions.dispatchCommand(MOVE).catch(() => undefined);
    await Promise.resolve();
    workspace.actions.releaseDeletedDesign("a");
    response.reject(new Error("gone"));
    await edit;
  });
  expect(queue.hasUnsettledEdits()).toBe(false);
});

it("accepts edits again when a deleted design comes back under the same id", async () => {
  await mount();
  const { queue } = getDesignerCommandCoordinator(api as never, workspace.state.commandScope);
  await act(async () => workspace.actions.releaseDeletedDesign("a"));
  await expect(workspace.actions.dispatchCommand(MOVE)).rejects.toThrow("the design was deleted");
  await act(async () => queue.observe("a", 2));
  api.dispatch.mockResolvedValue(ok(3));
  await act(async () => workspace.actions.dispatchCommand(MOVE));
  expect(api.dispatch.mock.calls.map(([, envelope]) => envelope.baseRevision)).toEqual([2]);
});

it("updates only the list for a change to another design", async () => {
  await mount();
  await act(async () => {
    changed(41, "b");
    emit({ type: "design.renamed", designId: "b", revision: 41 });
    emit({ type: "design.created", designId: "c", revision: 0 });
  });
  await tick();
  expect(api.listDesigns).toHaveBeenCalledTimes(1);
  expect(api.getSchematicProjection).not.toHaveBeenCalled();
});
