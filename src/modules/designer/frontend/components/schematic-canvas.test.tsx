// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesignerSchematicProjection } from "../../../../sdks";
import type { InteractionHandler } from "../../../../shared/frontend/canvas/interaction";
import {
  closeContextMenu,
  useContextMenuStore,
} from "../../../../shared/frontend/context-menu";
import { SchematicCanvas, type SchematicCanvasHandle } from "./SchematicCanvas";

const canvas = vi.hoisted(() => ({ handler: null as unknown }));
// The canvas text primitives fetch their font index on import.
vi.hoisted(() => vi.stubGlobal("fetch", () => new Promise(() => undefined)));
vi.mock("../../../../shared/frontend/canvas/interaction", async (original) => ({
  ...(await original<object>()),
  EdaCanvas: (props: { interactionHandler: unknown }) => {
    canvas.handler = props.interactionHandler;
    return null;
  },
}));

const GRID = 1_270_000;
let host: HTMLDivElement;
let root: Root;
const dispatchCommand = vi.fn(async () => ({ ok: true }));
const dispatchCommandsBatch = vi.fn(async (_commands: unknown[]) => undefined);
let actions: Record<string, unknown>;
const canvasRef = React.createRef<SchematicCanvasHandle>();
const onHintChange = vi.fn();
let selectedInPcb: ReadonlySet<string>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  dispatchCommand.mockClear();
  closeContextMenu();
  selectedInPcb = new Set();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  actions = new Proxy({ dispatchCommand, dispatchCommandsBatch } as Record<string, unknown>, {
    get: (target, name: string) => (target[name] ??= vi.fn()),
  });
});

const mount = (sheet: Partial<DesignerSchematicProjection> = {}) => {
  const projection = {
    designId: "a", revision: 1, parts: [], wires: [], labels: [], nets: [],
    junctions: [], primitives: [], ...sheet,
  } as DesignerSchematicProjection;
  return act(async () =>
    root.render(
      <SchematicCanvas
        ref={canvasRef}
        {...({
          projection, selectedPartIds: selectedInPcb, selectedPinId: null,
          selectedLabelId: null, wireSourcePinId: null, draggingComponentId: null,
          dragPlacementLoading: false, dragPlacementDetail: null,
          dragGhostNm: null, actions, onHintChange,
        } as unknown as React.ComponentProps<typeof SchematicCanvas>)}
      />,
    ),
  );
};
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const press = (key: string, init: KeyboardEventInit = {}) =>
  act(async () => {
    const section = host.querySelector<HTMLElement>("[tabindex='0']")!;
    section.focus();
    section.dispatchEvent(
      new KeyboardEvent("keydown", {
        key, code: `Key${key.toUpperCase()}`, bubbles: true, cancelable: true, ...init,
      }),
    );
  });
/** Type a net name into the open dialog and confirm it. */
const enterName = async (name: string) => {
  const input = dialog()!.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      name,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
  });
};
const at = (x: number, y: number) => {
  const point = { x: Math.round(x * GRID), y: Math.round(y * GRID) };
  return {
    worldPoint: point, snappedPoint: point, screenPoint: { x: 0, y: 0 },
    modifiers: { shift: false, ctrl: false, meta: false, alt: false },
    button: 0,
  } as never;
};
const handler = () => canvas.handler as InteractionHandler;
const click = (x = 2, y = 0) =>
  act(async () => {
    handler().onPointerDown?.(at(x, y));
    handler().onPointerUp?.(at(x, y));
  });
const menuItems = async (x: number, y: number) => {
  await act(async () => handler().onContextMenu?.(at(x, y)));
  return useContextMenuStore.getState().groups.flatMap((group) => group.items);
};
const dialog = () => document.querySelector("[role='dialog']");

it("L asks for the net name before it places anything", async () => {
  await mount();
  await press("l");
  expect(dialog()?.getAttribute("aria-label")).toBe("Place net label");
  await click();
  expect(dispatchCommand).not.toHaveBeenCalled();
});

it("places the typed name, once", async () => {
  await mount();
  await press("l");
  await enterName(" SDA ");
  expect(dialog()).toBeNull();
  await click();
  expect(dispatchCommand).toHaveBeenCalledTimes(1);
  expect(dispatchCommand).toHaveBeenCalledWith({
    type: "upsert_label",
    text: "SDA",
    labelId: undefined,
    positionNm: { x: 2 * GRID, y: 0 },
  });
  await click();
  expect(dispatchCommand).toHaveBeenCalledTimes(1);
});

it("a label placed close to another one does not replace it", async () => {
  await mount({
    labels: [{ id: "old", text: "SDA", positionNm: { x: 2 * GRID, y: 0 } }],
  });
  const place = async (x: number, y: number) => {
    await press("l");
    await enterName("SCL");
    await click(x, y);
    return (dispatchCommand.mock.lastCall as unknown[] | undefined)?.[0];
  };
  expect(await place(2.6, 0)).toEqual({
    type: "upsert_label", text: "SCL", labelId: undefined,
    positionNm: { x: 3 * GRID, y: 0 },
  });
  // On the very same point the new name takes the place of the old one.
  expect(await place(2.2, 0)).toMatchObject({ labelId: "old" });
});

it("G places a ground port, also after a net name was entered", async () => {
  await mount();
  await press("l");
  await enterName("SDA");
  await press("g");
  await click();
  expect(dispatchCommand.mock.calls).toEqual([
    [{ type: "place_gnd_port", positionNm: { x: 2 * GRID, y: 0 }, rotationDeg: 0 }],
  ]);
});

type PinAt = {
  id: string; at: [number, number]; unit?: number; type?: string;
};

/** A part at the origin; `box` is its drawing in grid steps. */
type Box = [minX: number, minY: number, maxX: number, maxY: number];
/** `shapes` are the outlines of the bodies. */
function part(pins: PinAt[], box: Box, shapes: Box[] = []) {
  const [minX, minY, maxX, maxY] = box.map((value) => value * 1.27);
  const graphics = shapes.map(([x, y, right, top]) => ({
    kind: "rect", x: x * 1.27, y: y * 1.27, width: (right - x) * 1.27, height: (top - y) * 1.27, strokeWidthMm: 0,
  }));
  return {
    id: "U1", reference: "U1", positionNm: { x: 0, y: 0 }, rotationDeg: 0,
    mirrored: false,
    symbol: { preview: { graphics, bounds: { minX, minY, maxX, maxY } } },
    pins: pins.map(({ id, at: [x, y], unit, type }) => ({
      id, number: id, name: id, electricalType: type ?? "passive", unit: unit ?? 1,
      localPositionNm: { x: x * GRID, y: y * GRID },
      worldPositionNm: { x: x * GRID, y: y * GRID },
    })),
  } as unknown as DesignerSchematicProjection["parts"][number];
}
const wire = (id: string, ...points: Array<[number, number]>) => ({
  id, sourcePinId: "a", targetPinId: "b",
  pointsNm: points.map(([x, y]) => ({ x: x * GRID, y: y * GRID })),
});
const net = (id: string, pinIds: string[], wireIds: string[] = []) => ({
  id, name: id, pinIds, wireIds, labelIds: [], primitiveIds: [],
});
const selected = () => ({
  part: (actions.setSelectedPartId as ReturnType<typeof vi.fn>).mock.lastCall?.[0],
  wire: (actions.setSelectedWireId as ReturnType<typeof vi.fn>).mock.lastCall?.[0],
});

it("a wire that runs through a part's box is what a click selects", async () => {
  const pins: PinAt[] = [{ id: "1", at: [-6, 2] }, { id: "2", at: [-6, -2] }];
  await mount({
    parts: [part(pins, [-6, -6, 6, 6])],
    wires: [wire("w", [-6, -2], [-3, -2], [-3, 10])],
  });
  await click(-3, 3);
  expect(selected()).toEqual({ part: null, wire: "w" });
  await click(2, 0);
  expect(selected()).toEqual({ part: "U1", wire: null });
});

it("opens with the part that was selected on the board", async () => {
  selectedInPcb = new Set(["U1", "deleted meanwhile"]);
  await mount({ parts: [part([], [-6, -6, 6, 6])] });
  expect(selected().part).toBe("U1");
  expect((actions.setSelectedPartIds as ReturnType<typeof vi.fn>).mock.lastCall?.[0]).toEqual(
    new Set(["U1"]),
  );
});

it("the space between two units of a part does not belong to it", async () => {
  await mount({
    parts: [
      part(
        [
          { id: "1", at: [-20, 0] }, { id: "2", at: [-10, 0] },
          { id: "3", at: [10, 0], unit: 2 }, { id: "4", at: [20, 0], unit: 2 },
        ],
        [-20, -4, 20, 4],
        [[-18, -4, -12, 4], [12, -4, 18, 4]],
      ),
    ],
  });
  await click(5, 3);
  expect(selected().part).toBeNull();
  for (const x of [-15, 15]) {
    await click(5, 3);
    await click(x, 3);
    expect(selected().part).toBe("U1");
  }
});

it("a part of an imported schematic is only where its units are drawn", async () => {
  await mount({
    parts: [
      part(
        [
          { id: "1", at: [-3, 0] }, { id: "2", at: [3, 0] },
          { id: "3", at: [97, 40], unit: 2 }, { id: "4", at: [103, 40], unit: 2 },
        ],
        [-3, -3, 103, 52],
        // The second unit stands on its pins.
        [[-2, -2, 2, 2], [97, 44, 103, 52]],
      ),
    ],
  });
  const drag = async (from: [number, number], to: [number, number]) => {
    await act(async () => handler().onPointerDown?.(at(...from)));
    await act(async () => handler().onPointerMove?.(at(...to)));
    await act(async () => handler().onPointerUp?.(at(...to)));
  };
  for (const [x, y] of [[0, 40], [100, 0], [50, 20]] as const) {
    await click(100, 51);
    expect(selected().part).toBe("U1");
    await drag([x, y], [x, y]);
    expect(selected().part).toBeNull();
  }
  // A box from right to left takes what it touches.
  await drag([110, 60], [90, 35]);
  expect(selected().part).toBe("U1");
  await drag([60, 30], [40, 10]);
  expect(selected().part).toBeNull();
});

it("a part's menu marks its unused pins no-connect, or only the one clicked", async () => {
  await mount({
    parts: [
      part(
        [
          { id: "1", at: [-6, 0] }, { id: "2", at: [6, 0] }, { id: "3", at: [6, 4] },
          { id: "4", at: [0, 6], type: "power_in" },
        ],
        [-6, -6, 6, 6],
      ),
    ],
    wires: [wire("w", [-6, 0], [-9, 0])],
    nets: [net("n1", ["1"], ["w"]), net("n2", ["2"]), net("n3", ["3"]), net("n4", ["4"])],
  });
  const markItem = async (x: number, y: number) => {
    const item = (await menuItems(x, y)).find(({ id }) => id === "mark-no-connect");
    if (item?.kind !== "action") throw new Error("no such menu item");
    return item;
  };
  const mark = (pinId: string) => ({
    type: "set_pin_electrical_intent", pinId, intent: "no_connect",
  });

  // Not the power pin: an unpowered chip must stay an error.
  const all = await markItem(0, 0);
  expect(all.label).toBe("Mark 2 unconnected pins no-connect");
  await act(async () => all.onSelect());
  expect(dispatchCommand).toHaveBeenLastCalledWith({
    type: "batch_commands", commands: [mark("2"), mark("3")],
  });

  const one = await markItem(6, 4);
  expect(one.label).toBe("Mark pin 3 no-connect");
  await act(async () => one.onSelect());
  expect(dispatchCommand).toHaveBeenLastCalledWith(mark("3"));
  expect(actions.setError).not.toHaveBeenCalled();

  dispatchCommand.mockRejectedValueOnce(new Error("offline"));
  await act(async () => one.onSelect());
  expect(actions.setError).toHaveBeenLastCalledWith("offline");
});

const partCommands = (type: string) =>
  dispatchCommand.mock.calls.flatMap((call) => {
    const [command] = call as unknown as [{ type: string; commands?: { type: string }[] }];
    return (command.commands ?? [command]).filter((step) => step.type === type);
  });
const hint = () => onHintChange.mock.lastCall?.[0] as string;
const moveTo = (x: number, y: number) =>
  act(async () => handler().onPointerMove?.(at(x, y)));

it("R, Shift+R and X turn the part on the cursor, and the next part starts upright", async () => {
  // Selected before the part was picked up: it must not turn with it.
  await mount({ parts: [part([], [-6, -6, 6, 6])] });
  await click(0, 0);
  const arm = () =>
    act(async () =>
      canvasRef.current!.armComponentPlacement({
        component: { id: "c" }, symbol: { preview: null },
      } as never),
    );
  await arm();
  expect(host.contains(document.activeElement)).toBe(true);
  expect(hint()).toContain("R rotate");
  for (const key of ["r", "r", "r"]) await press(key);
  await press("R", { shiftKey: true });
  await press("x");
  await press("r");
  await click(20, 0);
  await arm();
  await click(30, 0);
  expect(partCommands("place_part")).toEqual([
    { type: "place_part", componentId: "c", positionNm: { x: 20 * GRID, y: 0 }, rotationDeg: 270, mirrored: true },
    { type: "place_part", componentId: "c", positionNm: { x: 30 * GRID, y: 0 }, rotationDeg: 0, mirrored: false },
  ]);
  expect(partCommands("rotate_part")).toEqual([]);
});

it("each press of R turns the selected part on, also before the last turn is stored", async () => {
  selectedInPcb = new Set(["U1"]);
  await mount({ parts: [part([], [-6, -6, 6, 6])] });
  let stored = () => {};
  dispatchCommandsBatch.mockImplementation(() => new Promise((resolve) => { stored = () => resolve(undefined); }));
  const sent = () => dispatchCommandsBatch.mock.calls.map(([commands]) => (commands[0] as { rotationDeg: number }).rotationDeg);
  await press("r");
  await press("r");
  await press("R", { shiftKey: true });
  expect(sent()).toEqual([90, 180, 90]);
  await act(async () => stored());
  await press("r");
  // Nothing under way: from what the schematic shows.
  expect(sent().at(-1)).toBe(90);
  dispatchCommandsBatch.mockImplementation(async () => undefined);
});

it("X goes on from the turn or mirror that is not stored yet, and R from the mirror", async () => {
  selectedInPcb = new Set(["U1"]);
  await mount({ parts: [{ ...part([], [-6, -6, 6, 6]), mirrored: false }] });
  dispatchCommandsBatch.mockClear();
  dispatchCommandsBatch.mockImplementation(() => new Promise(() => {}));
  for (const key of ["x", "r", "x", "x"]) await press(key);
  expect(dispatchCommandsBatch.mock.calls.map(([commands]) => commands)).toEqual([
    [{ type: "mirror_part", partId: "U1", mirrored: true }],
    [{ type: "rotate_part", partId: "U1", rotationDeg: 90 }],
    [
      { type: "mirror_part", partId: "U1", mirrored: false },
      { type: "rotate_part", partId: "U1", rotationDeg: 270 },
    ],
    [
      { type: "mirror_part", partId: "U1", mirrored: true },
      { type: "rotate_part", partId: "U1", rotationDeg: 90 },
    ],
  ]);
  dispatchCommandsBatch.mockImplementation(async () => undefined);
});

it("the menu says which way a part turns", async () => {
  await mount({ parts: [part([], [-6, -6, 6, 6])] });
  const items = await menuItems(0, 0);
  const pick = (label: string) => {
    const item = items.find((entry) => entry.kind === "action" && entry.label === label);
    if (item?.kind !== "action") throw new Error(label);
    return item;
  };
  // Angles count counter-clockwise on the sheet, because y points up.
  for (const [label, shortcut, rotationDeg] of [
    ["Rotate 90° counter-clockwise", "R", 90],
    ["Rotate 90° clockwise", "Shift+R", 270],
  ] as const) {
    dispatchCommandsBatch.mockClear();
    expect(pick(label).shortcut).toBe(shortcut);
    await act(async () => pick(label).onSelect());
    expect(dispatchCommandsBatch.mock.lastCall?.[0]).toEqual([{ type: "rotate_part", partId: "U1", rotationDeg }]);
  }
});

it("a copy never lands exactly on another part, also when the last copy is not there yet", async () => {
  const chip = part([], [-6, -6, 6, 6]);
  // An older copy that was not moved lies where the first one would go.
  await mount({ parts: [chip, { ...chip, id: "U2", positionNm: { x: 2 * GRID, y: 2 * GRID } }] });
  selectedInPcb = new Set(["U1"]);
  await click(-5, -5);
  expect(selected().part).toBe("U1");
  for (let i = 0; i < 3; i += 1) await press("d", { ctrlKey: true });
  expect(partCommands("duplicate_part")).toEqual(
    [4, 6, 8].map((steps) => ({ type: "duplicate_part", partId: "U1", positionNm: { x: steps * GRID, y: steps * GRID } })),
  );
});

it("undo and redo count before the editor knows that there is something to undo", async () => {
  actions.undo = vi.fn(async () => undefined);
  actions.redo = vi.fn(async () => undefined);
  await mount({ parts: [part([], [-6, -6, 6, 6])] });
  await press("z", { ctrlKey: true });
  await press("Z", { ctrlKey: true, shiftKey: true });
  await press("y", { ctrlKey: true });
  expect(actions.undo).toHaveBeenCalledTimes(1);
  expect(actions.redo).toHaveBeenCalledTimes(2);
});

it("the idle hint says how a wire starts, and W starts one", async () => {
  await mount({ parts: [part([{ id: "1", at: [-6, 0] }], [-6, -6, 6, 6])] });
  expect(hint()).toContain("Click a pin to start a wire (W)");
  await press("w");
  expect(hint()).toContain("Click a pin to start the wire");
  // A click beside the pin does not pick up the part instead.
  await click(2, 2);
  expect(selected().part).toBeNull();
  await click(-6, 0);
  expect(actions.setWireSourcePinId).toHaveBeenLastCalledWith("1");
  await press("Escape");
  expect(actions.setWireSourcePinId).toHaveBeenLastCalledWith(null);
  await moveTo(-6, 0);
  await press("w");
  expect(actions.setWireSourcePinId).toHaveBeenLastCalledWith("1");
  await press("Escape");
  await press("w");
  await press("Escape");
  expect(hint()).toContain("Click a pin to start a wire (W)");
});

it("X mirrors the selected part and Ctrl+D copies it, by key and by menu", async () => {
  const chip = { ...part([], [-6, -6, 6, 6]), rotationDeg: 90 };
  await mount({ parts: [chip] });
  await click(0, 0);
  await press("x");
  expect(dispatchCommand).not.toHaveBeenCalled();
  expect(dispatchCommandsBatch.mock.lastCall).toEqual([
    [
      { type: "mirror_part", partId: "U1", mirrored: true },
      // Turned as well, so the part flips left to right on the sheet.
      { type: "rotate_part", partId: "U1", rotationDeg: 270 },
    ],
  ]);
  await press("d", { ctrlKey: true });
  const copy = { type: "duplicate_part", partId: "U1", positionNm: { x: 2 * GRID, y: 2 * GRID } };
  expect(partCommands("duplicate_part")).toEqual([copy]);
  // The copy is what the user goes on with.
  // A part that was placed just before may arrive first; it is not the copy.
  const placed = { ...chip, id: "U9", positionNm: { x: 40 * GRID, y: 0 } };
  await mount({ parts: [chip, placed] });
  expect(selected().part).toBe("U1");
  await mount({ parts: [chip, placed, { ...chip, id: "U2", positionNm: copy.positionNm }] });
  expect(selected().part).toBe("U2");

  const labels = (await menuItems(0, 0)).flatMap((item) =>
    item.kind === "action" ? [item.label] : [],
  );
  expect(labels).toEqual(expect.arrayContaining(["Mirror", "Duplicate"]));
});
