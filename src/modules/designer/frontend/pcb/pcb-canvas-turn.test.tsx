// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InteractionHandler } from "../../../../shared/frontend/canvas/interaction";
import type { DesignerPcbProjection } from "../../../../sdks";
import { PcbCanvas } from "./PcbCanvas";

const canvas = vi.hoisted(() => ({ handler: null as unknown }));
const api = vi.hoisted(() => ({
  getPcbProjection: vi.fn(),
  getHistory: vi.fn(async () => ({ canUndo: false, canRedo: false, undoDepth: 0, redoDepth: 0 })),
  getDrcResult: vi.fn(async () => null),
}));
// The canvas text primitives fetch their font index on import.
vi.hoisted(() => vi.stubGlobal("fetch", () => new Promise(() => undefined)));
vi.mock("../api", () => ({ createDesignerApi: () => api }));
vi.mock("./PcbScene", () => ({ PcbScene: () => null }));
const EdaCanvas = vi.hoisted(() => (props: { interactionHandler: unknown }) => {
  canvas.handler = props.interactionHandler;
  return null;
});
vi.mock("../../../../shared/frontend/canvas/interaction", async (original) => ({
  ...(await original<object>()),
  EdaCanvas,
}));
vi.mock("../../../../shared/frontend/canvas/interaction/EdaCanvas", () => ({ EdaCanvas }));

const NM = 1_000_000;
const pad = {
  id: "1", number: "1", type: "smd", shape: "rect", centerMm: { x: 0, y: 0 },
  widthMm: 4, heightMm: 4, rotationDeg: 0, layer: "F.Cu", layers: ["F.Cu"],
};
const board = {
  designId: "a", revision: 1, netNames: {}, traces: [], vias: [], zones: [], keepouts: [],
  placements: [{
    id: "p1", partId: "U1", reference: "U1", positionMm: { x: 0, y: 0 }, rotationDeg: 0, layer: "F.Cu", mirrored: false,
    lockedAt: null, padNets: [],
    footprint: {
      footprintId: "f", name: "F", mountType: "smd", sourceHash: "h",
      preview: {
        kind: "footprint", units: "mm", name: "F", pads: [pad], graphics: [], labels: [], warnings: [],
        bounds: { minX: -2, minY: -2, maxX: 2, maxY: 2 },
      },
    },
  }],
  freePads: [], freeHoles: [], overlayTexts: [], overlayShapes: [], ratsnest: [], unresolvedFootprints: [],
  board: {
    outline: { kind: "rect", widthMm: 100, heightMm: 80, centerMm: { x: 0, y: 0 } },
    activeLayer: "F.Cu", visibleLayers: ["F.Cu", "B.Cu", "Edge.Cuts"], layerCount: 2,
    netClasses: [{ id: "default", name: "Default", traceWidthMm: 0.25, clearanceMm: 0.2, viaDiameterMm: 0.8, viaDrillMm: 0.4 }],
    tracePresets: [0.25], fabricator: "custom", displayMode: "normal",
    solderMaskExpansionMm: 0.05, solderPasteExpansionMm: -0.05, updatedAt: "2026-10-22T00:00:00.000Z",
    designRules: {
      clearance: { traceToTraceMm: 0.2, traceToPadMm: 0.25, padToPadMm: 0.25, traceToViaMm: 0.25, viaToViaMm: 0.3, copperToBoardEdgeMm: 0.5 },
      minimums: { traceWidthMm: 0.2, drillSizeMm: 0.4, annularRingMm: 0.2, viaDiameterMm: 0.8, viaDrillMm: 0.4 },
    },
  },
} as unknown as DesignerPcbProjection;

let host: HTMLDivElement;
let root: Root;
/** Nothing is stored before the test is over. */
const dispatchCommand = vi.fn(() => new Promise<never>(() => {}));

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 5))));
const pointer = (name: "onPointerDown" | "onPointerMove" | "onPointerUp", x: number, y: number) =>
  act(async () => {
    const point = { x: x * NM, y: y * NM };
    (canvas.handler as InteractionHandler)[name]?.({
      worldPoint: point, snappedPoint: point, screenPoint: { x: x * 10, y: y * 10 },
      modifiers: { shift: false, ctrl: false, meta: false, alt: false }, button: 0,
    } as never);
  });
const press = (key: string) =>
  act(async () => {
    const section = host.querySelector<HTMLElement>("[tabindex='0']")!;
    section.focus();
    section.dispatchEvent(new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}`, bubbles: true, cancelable: true }));
  });
const sent = () => dispatchCommand.mock.calls.map((call) => (call as unknown[])[0]);

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  dispatchCommand.mockClear();
  api.getPcbProjection.mockResolvedValue(board);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <PcbCanvas moduleId="designer" designId="a" dispatchCommand={dispatchCommand} selectedPartIds={new Set(["U1"])} onSelectedPartsChange={() => {}} />,
    ),
  );
  await settle();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("R during a drag turns on from the turn that is still being stored", async () => {
  await press("r");
  expect(sent()).toEqual([{ type: "pcb_rotate_placement", placementId: "p1", rotationDeg: 90 }]);
  await pointer("onPointerDown", 0, 0);
  await pointer("onPointerMove", 10, 0);
  await press("r");
  await pointer("onPointerUp", 10, 0);
  expect(sent()[1]).toEqual({
    type: "batch_commands",
    commands: [
      { type: "pcb_move_placement", placementId: "p1", positionMm: { x: 10, y: 0 } },
      { type: "pcb_rotate_placement", placementId: "p1", rotationDeg: 180 },
    ],
  });
});

it("a part that ends its drag where and as it was is not changed", async () => {
  await pointer("onPointerDown", 0, 0);
  for (let i = 0; i < 4; i += 1) await press("r");
  await pointer("onPointerUp", 0, 0);
  expect(sent()).toEqual([]);
});
