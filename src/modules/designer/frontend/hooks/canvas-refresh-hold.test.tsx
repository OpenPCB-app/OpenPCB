// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InteractionHandler } from "../../../../shared/frontend/canvas/interaction";
import { CommandRetainedError, RevisionConflictError } from "../../../../shared/frontend/commands/revision-command-queue";
import type { DesignerPcbProjection, DesignerSchematicProjection } from "../../../../sdks";
import { SchematicCanvas } from "../components/SchematicCanvas";
import { PcbCanvas } from "../pcb/PcbCanvas";

const canvas = vi.hoisted(() => ({ handler: null as unknown }));
const api = vi.hoisted(() => ({
  getPcbProjection: vi.fn(),
  getHistory: vi.fn(),
  getDrcResult: vi.fn(),
  dispatch: vi.fn(),
}));
// The canvas text primitives fetch their font index on import.
vi.hoisted(() => vi.stubGlobal("fetch", () => new Promise(() => undefined)));
vi.mock("../api", () => ({ createDesignerApi: () => api }));
vi.mock("../pcb/PcbScene", () => ({ PcbScene: () => null }));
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
const probes = new Set<() => boolean>();
const registerInteraction = (probe: () => boolean) => {
  probes.add(probe);
  return () => void probes.delete(probe);
};
const held = () => [...probes].some((probe) => probe());
let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 5))));
type PointerHandler = "onPointerDown" | "onPointerMove" | "onPointerUp";
const pointer = (name: PointerHandler, x: number, y: number) => {
  const point = { x: x * NM, y: y * NM };
  (canvas.handler as InteractionHandler)[name]?.({
    worldPoint: point,
    snappedPoint: point,
    screenPoint: { x: x * 10, y: y * 10 },
    modifiers: { shift: false, ctrl: false, meta: false, alt: false },
    button: 0,
  } as never);
};
const send = async (name: PointerHandler, x: number, y: number) => {
  await act(async () => pointer(name, x, y));
};
const section = () => host.querySelector<HTMLElement>("[tabindex='0']")!;
const key = async (value: string, code = `Key${value.toUpperCase()}`, init: KeyboardEventInit = {}) => {
  await act(async () => {
    section().focus();
    section().dispatchEvent(new KeyboardEvent("keydown", { key: value, code, bubbles: true, cancelable: true, ...init }));
  });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  probes.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  api.getDrcResult.mockResolvedValue(null);
  api.getHistory.mockResolvedValue({ canUndo: false, canRedo: false, undoDepth: 0, redoDepth: 0 });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const primitive = (id: string, x: number) => ({
  id, kind: "gnd", positionNm: { x: x * NM, y: 0 }, rotationDeg: 0,
});
async function mountSchematic(dispatchCommand = vi.fn(), dispatchCommandsBatch = vi.fn(async () => undefined)) {
  const actions = new Proxy({ registerInteraction, dispatchCommand, dispatchCommandsBatch } as Record<string, unknown>, {
    get: (target, name: string) => (target[name] ??= vi.fn(async () => undefined)),
  });
  const projection = {
    designId: "a", revision: 1, parts: [], wires: [], labels: [], nets: [], junctions: [],
    primitives: [primitive("g1", 0), primitive("g2", 20)],
  } as unknown as DesignerSchematicProjection;
  await act(async () =>
    root.render(
      <SchematicCanvas
        {...({
          projection, selectedPartIds: new Set<string>(), selectedPinId: null, selectedLabelId: null,
          wireSourcePinId: null, draggingComponentId: null,
          dragPlacementLoading: false, dragPlacementDetail: null, dragGhostNm: null, actions,
        } as unknown as React.ComponentProps<typeof SchematicCanvas>)}
      />,
    ),
  );
}

it("schematic: a marquee holds, and ends off canvas too", async () => {
  await mountSchematic();
  expect(probes.size).toBe(1);
  expect(held()).toBe(false);
  await send("onPointerDown", 50, 50);
  await send("onPointerMove", 60, 60);
  expect(held()).toBe(true);
  window.dispatchEvent(new PointerEvent("pointerup"));
  await settle();
  expect(held()).toBe(false);
});

it("schematic: a drag holds until its drop is on its way", async () => {
  let accept!: () => void;
  const batch = vi.fn(() => new Promise<undefined>((done) => (accept = () => done(undefined))));
  await mountSchematic(vi.fn(), batch);
  const drag = async (x: number) => {
    await send("onPointerDown", x, -1.5);
    await send("onPointerMove", x, -10);
    expect(held()).toBe(true);
    await send("onPointerUp", x, -10);
    await act(async () => void window.dispatchEvent(new PointerEvent("pointerup")));
    await settle();
  };
  await drag(0);
  expect(batch).toHaveBeenCalledTimes(1);
  expect(held()).toBe(false);
  // The second drop waits for the first, outside the command queue.
  await drag(20);
  expect(batch).toHaveBeenCalledTimes(1);
  expect(held()).toBe(true);
  accept();
  await settle();
  expect(batch).toHaveBeenCalledTimes(2);
  expect(held()).toBe(false);
});

it("schematic: a wire holds until Escape, blur or a conflict", async () => {
  const dispatchCommand = vi.fn(async () => {
    throw new RevisionConflictError("changed");
  });
  await mountSchematic(dispatchCommand);
  const start = () => send("onPointerDown", 0, 0).then(() => send("onPointerUp", 0, 0));
  await start();
  expect(held()).toBe(true);
  await key("Escape", "Escape");
  expect(held()).toBe(false);
  await start();
  expect(held()).toBe(true);
  await act(async () => void window.dispatchEvent(new Event("blur")));
  expect(held()).toBe(false);
  await act(async () => section().focus());
  await start();
  await send("onPointerDown", 20, 0);
  await settle();
  expect(dispatchCommand).toHaveBeenCalled();
  expect(held()).toBe(false);
});

const board = {
  designId: "a", revision: 1, netNames: { n1: "GND" }, traces: [],
  vias: [{ id: "v1", netClassId: "default", centerMm: { x: 20, y: 20 }, diameterMm: 0.8, drillMm: 0.4, netId: "n1", fromLayer: "F.Cu", toLayer: "B.Cu", lockedAt: null }], zones: [], keepouts: [],
  placements: [], freePads: [], overlayTexts: [], overlayShapes: [], ratsnest: [], unresolvedFootprints: [],
  freeHoles: [{ id: "h1", centerMm: { x: 10, y: 10 }, drillMm: 3, lockedAt: null }],
  board: {
    outline: { kind: "rect", widthMm: 100, heightMm: 80, centerMm: { x: 0, y: 0 } },
    activeLayer: "F.Cu", visibleLayers: ["F.Cu", "B.Cu", "Edge.Cuts"], layerCount: 2,
    netClasses: [{ id: "default", name: "Default", traceWidthMm: 0.25, clearanceMm: 0.2, viaDiameterMm: 0.8, viaDrillMm: 0.4 }], tracePresets: [0.25], fabricator: "custom", displayMode: "normal",
    solderMaskExpansionMm: 0.05, solderPasteExpansionMm: -0.05, updatedAt: "2026-10-22T00:00:00.000Z",
    designRules: {
      clearance: {
        traceToTraceMm: 0.2, traceToPadMm: 0.25, padToPadMm: 0.25, traceToViaMm: 0.25,
        viaToViaMm: 0.3, copperToBoardEdgeMm: 0.5,
      },
      minimums: {
        traceWidthMm: 0.2, drillSizeMm: 0.4, annularRingMm: 0.2, viaDiameterMm: 0.8, viaDrillMm: 0.4,
      },
    },
  },
} as unknown as DesignerPcbProjection;
const nothingSelected = { selectedPartIds: new Set<string>(), onSelectedPartsChange: () => {} };
async function mountPcb(dispatchCommand = vi.fn(), extra: object = {}) {
  api.getPcbProjection.mockResolvedValue(board);
  await act(async () =>
    root.render(
      <PcbCanvas
        {...nothingSelected}
        moduleId="designer"
        designId="a"
        dispatchCommand={dispatchCommand}
        registerInteraction={registerInteraction}
        {...extra}
      />,
    ),
  );
  await settle();
}

it("pcb: a click ends its drag, also when React has not rendered between press and release", async () => {
  await mountPcb();
  await act(async () => {
    pointer("onPointerDown", 10, 10);
    pointer("onPointerUp", 10, 10);
  });
  expect(held()).toBe(false);
});

it("pcb: a drag holds, and a lost pointer releases it without a command", async () => {
  const dispatchCommand = vi.fn();
  await mountPcb(dispatchCommand);
  expect(probes.size).toBe(1);
  expect(held()).toBe(false);
  await send("onPointerDown", 10, 10);
  await send("onPointerMove", 15, 15);
  expect(held()).toBe(true);
  await act(async () => void window.dispatchEvent(new PointerEvent("pointercancel")));
  expect(held()).toBe(false);
  expect(dispatchCommand).not.toHaveBeenCalled();
});

it("pcb: the route tool holds only once a trace is started", async () => {
  await mountPcb();
  await key("r");
  expect(held()).toBe(false);
  await send("onPointerDown", 20, 20);
  await send("onPointerMove", 25, 20);
  expect(held()).toBe(true);
  await key("Escape", "Escape");
  expect(held()).toBe(false);
  await send("onPointerDown", 20, 20);
  expect(held()).toBe(true);
  await act(async () => void window.dispatchEvent(new Event("blur")));
  expect(held()).toBe(false);
});

it("pcb: a sketch tool holds only while a ring is being drawn", async () => {
  await mountPcb();
  await key("o");
  expect(held()).toBe(false);
  await send("onPointerDown", 0, 0);
  await send("onPointerUp", 0, 0);
  expect(held()).toBe(true);
  await key("o");
  expect(held()).toBe(false);
});

it("pcb: leaving the tool any other way ends its session too", async () => {
  const propertiesTarget = document.createElement("div");
  host.append(propertiesTarget);
  await mountPcb(vi.fn(), { propertiesTarget });
  await key("o");
  await send("onPointerDown", 0, 0);
  expect(held()).toBe(true);
  await key("h");
  expect(held()).toBe(false);
  await key("r");
  await send("onPointerDown", 20, 20);
  expect(held()).toBe(true);
  await act(async () =>
    [...propertiesTarget.querySelectorAll("button")].find((node) => node.textContent?.includes("Edit"))!.click(),
  );
  expect(held()).toBe(false);
});

it.each([
  ["refused because the design changed", RevisionConflictError],
  ["held back behind another edit", CommandRetainedError],
])("pcb: a trace %s does not keep the hold", async (_name, Refusal) => {
  const dispatchCommand = vi.fn(async () => {
    throw new Refusal("kept for review");
  });
  await mountPcb(dispatchCommand);
  await key("r");
  await send("onPointerDown", 20, 20);
  await send("onPointerMove", 25, 20);
  await send("onPointerDown", 25, 20);
  expect(held()).toBe(true);
  await key("Enter", "Enter");
  await settle();
  expect(dispatchCommand).toHaveBeenCalledWith(expect.objectContaining({ type: "pcb_commit_route" }));
  expect(held()).toBe(false);
});

it("pcb: a refresh keeps a typed board size, and shows a new one once nothing is typed", async () => {
  const propertiesTarget = document.createElement("div");
  host.append(propertiesTarget);
  await mountPcb(vi.fn(), { propertiesTarget, commandRevision: 1 });
  const button = (label: string) =>
    [...propertiesTarget.querySelectorAll("button")].find((node) => node.textContent?.includes(label))!;
  const width = () => propertiesTarget.querySelector<HTMLInputElement>('input[aria-label="Width"]')!;
  const resizedElsewhere = async (revision: number, widthMm: number) => {
    const outline = { ...board.board.outline, widthMm };
    api.getPcbProjection.mockResolvedValue({ ...board, revision, board: { ...board.board, outline } });
    await act(async () =>
      root.render(
        <PcbCanvas {...nothingSelected} moduleId="designer" designId="a" dispatchCommand={vi.fn()} commandRevision={revision} propertiesTarget={propertiesTarget} />,
      ),
    );
    await settle();
  };
  await act(async () => button("Edit").click());
  expect(width().value).toBe("100");
  await resizedElsewhere(2, 90);
  expect(width().value).toBe("90");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(width(), "55");
    width().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await resizedElsewhere(3, 80);
  expect(width().value).toBe("55");
});

it("pcb: the user's own board shape change replaces a typed size", async () => {
  const propertiesTarget = document.createElement("div");
  host.append(propertiesTarget);
  let revision = 1;
  const stored = (widthMm: number) => {
    revision += 1;
    const outline = { ...board.board.outline, widthMm };
    api.getPcbProjection.mockResolvedValue({ ...board, revision, board: { ...board.board, outline } });
    return { revision } as never;
  };
  api.getHistory.mockResolvedValue({ canUndo: true, canRedo: false, undoDepth: 1, redoDepth: 0 });
  await mountPcb(vi.fn(async () => stored(44)), {
    propertiesTarget,
    commandRevision: 1,
    runHistory: vi.fn(async () => stored(100)),
  });
  const button = (label: string) =>
    [...host.querySelectorAll("button"), ...propertiesTarget.querySelectorAll("button")].find((node) => `${node.getAttribute("aria-label")} ${node.textContent}`.includes(label))!;
  const width = () => propertiesTarget.querySelector<HTMLInputElement>('input[aria-label="Width"]')!;
  const type = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(width(), value);
      width().dispatchEvent(new Event("input", { bubbles: true }));
    });
  await act(async () => button("Edit").click());
  await type("33");
  await act(async () => button("Fit to parts").click());
  await settle();
  expect(width().value).toBe("44");
  await type("33");
  await key("z", "KeyZ", { ctrlKey: true });
  await settle();
  expect(width().value).toBe("100");
});

it.each([
  ["accepted", "150", "150"],
  ["refused", "150", "100"],
])("pcb: a typed size that is applied and %s", async (outcome, during, after) => {
  const propertiesTarget = document.createElement("div");
  host.append(propertiesTarget);
  let answer!: () => void;
  const dispatchCommand = vi.fn(
    () =>
      new Promise((done, fail) => {
        answer = () => (outcome === "refused" ? fail(new RevisionConflictError("changed")) : done({ revision: 2 }));
      }),
  );
  await mountPcb(dispatchCommand as never, { propertiesTarget, commandRevision: 1 });
  const button = (label: string) =>
    [...propertiesTarget.querySelectorAll("button")].find((node) => node.textContent?.trim() === label)!;
  const width = () => propertiesTarget.querySelector<HTMLInputElement>('input[aria-label="Width"]')!;
  const typeWidth = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(width(), value);
      width().dispatchEvent(new Event("input", { bubbles: true }));
    });
  await act(async () => [...propertiesTarget.querySelectorAll("button")].find((node) => node.textContent?.includes("Edit"))!.click());
  await typeWidth("150");
  await act(async () => button("Apply").click());
  expect(width().value).toBe(during);
  // The new board arrives later: the field must not show the old size meanwhile.
  let arrive!: (value: DesignerPcbProjection) => void;
  if (outcome === "accepted")
    api.getPcbProjection.mockReturnValue(new Promise((done) => (arrive = done)));
  await act(async () => answer());
  await settle();
  expect(width().value).toBe(after);
  if (outcome === "accepted") {
    const outline = { ...board.board.outline, widthMm: 150 };
    await act(async () => arrive({ ...board, revision: 2, board: { ...board.board, outline } }));
    expect(width().value).toBe("150");
  }
});

it.each([
  ["an empty board is left alone", { freeHoles: [], vias: [] }, null],
  [
    "a drawn outline becomes a rectangle around the content",
    {
      vias: [],
      board: {
        ...board.board,
        outline: { ...board.board.outline, kind: "polygon", pointsMm: [{ x: -50, y: -40 }, { x: 50, y: -40 }, { x: 0, y: 40 }] },
      },
    },
    { type: "pcb_set_board_outline", outline: { kind: "rect", widthMm: 7, heightMm: 7, centerMm: { x: 10, y: 10 } } },
  ],
])("pcb: Fit to parts: %s", async (_name, over, command) => {
  const propertiesTarget = document.createElement("div");
  host.append(propertiesTarget);
  const dispatchCommand = vi.fn(async () => ({ revision: 2 }) as never);
  api.getPcbProjection.mockResolvedValue({ ...board, ...over } as never);
  await act(async () =>
    root.render(
      <PcbCanvas {...nothingSelected} moduleId="designer" designId="a" dispatchCommand={dispatchCommand} propertiesTarget={propertiesTarget} />,
    ),
  );
  await settle();
  await act(async () =>
    [...propertiesTarget.querySelectorAll("button")].find((node) => node.textContent?.includes("Fit to parts"))!.click(),
  );
  await settle();
  if (command) expect(dispatchCommand).toHaveBeenCalledWith(command);
  else {
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(propertiesTarget.textContent).toContain("Nothing to fit yet");
  }
});

it("pcb: a retained fit that is applied later leaves no typed size behind", async () => {
  const propertiesTarget = document.createElement("div");
  host.append(propertiesTarget);
  const refuse = vi.fn(async () => {
    throw new RevisionConflictError("changed");
  });
  const node = (revision: number) => (
    <PcbCanvas {...nothingSelected} moduleId="designer" designId="a" dispatchCommand={refuse} commandRevision={revision} propertiesTarget={propertiesTarget} />
  );
  api.getPcbProjection.mockResolvedValue(board);
  await act(async () => root.render(node(1)));
  await settle();
  const button = (label: string) =>
    [...propertiesTarget.querySelectorAll("button")].find((item) => item.textContent?.includes(label))!;
  const width = () => propertiesTarget.querySelector<HTMLInputElement>('input[aria-label="Width"]')!;
  await act(async () => button("Edit").click());
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(width(), "150");
    width().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Fit to parts").click());
  await settle();
  expect(refuse).toHaveBeenCalled();
  expect(width().value).toBe("100");
  // The queue notice applies it outside the canvas, which only sees the new board.
  const outline = { ...board.board.outline, widthMm: 80 };
  api.getPcbProjection.mockResolvedValue({ ...board, revision: 3, board: { ...board.board, outline } });
  await act(async () => root.render(node(3)));
  await settle();
  expect(width().value).toBe("80");
});

it("pcb: a typed size gives way to a retained size applied from the notice, and to leaving edit mode", async () => {
  const propertiesTarget = document.createElement("div");
  host.append(propertiesTarget);
  let revision = 0;
  const show = async (widthMm: number, boardSizeToken: number, designId = "a") => {
    revision += 1;
    api.getPcbProjection.mockResolvedValue({ ...board, designId, revision, board: { ...board.board, outline: { ...board.board.outline, widthMm } } });
    await act(async () =>
      root.render(
        <PcbCanvas {...nothingSelected} moduleId="designer" designId={designId} dispatchCommand={vi.fn(() => new Promise<never>(() => {}))} commandRevision={revision} boardSizeToken={boardSizeToken} propertiesTarget={propertiesTarget} />,
      ),
    );
    await settle();
  };
  const click = (label: string) =>
    act(async () => [...propertiesTarget.querySelectorAll("button")].find((item) => item.textContent?.includes(label))!.click());
  const width = () => propertiesTarget.querySelector<HTMLInputElement>('input[aria-label="Width"]');
  const type = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(width()!, value);
      width()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await show(100, 0);
  await click("Edit");
  await type("70");
  await show(80, 1);
  expect(width()!.value).toBe("80");
  await type("70");
  await click("Done");
  await click("Edit");
  expect(width()!.value).toBe("80");
  // A size on its way is no typed text: leaving edit mode must not show the old one.
  await type("66");
  await click("Apply");
  await click("Done");
  expect(propertiesTarget.textContent).toContain("66");
  expect(propertiesTarget.textContent).not.toContain("80 mm");
});
