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
import { SchematicCanvas } from "./SchematicCanvas";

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
let actions: Record<string, unknown>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  dispatchCommand.mockClear();
  closeContextMenu();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  actions = new Proxy({ dispatchCommand } as Record<string, unknown>, {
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
        {...({
          projection, selectedPartId: null, selectedPinId: null,
          selectedLabelId: null, wireSourcePinId: null, draggingComponentId: null,
          dragPlacementLoading: false, dragPlacementDetail: null,
          dragGhostNm: null, actions,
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

const press = (key: string) =>
  act(async () => {
    const section = host.querySelector<HTMLElement>("[tabindex='0']")!;
    section.focus();
    section.dispatchEvent(
      new KeyboardEvent("keydown", {
        key, code: `Key${key.toUpperCase()}`, bubbles: true, cancelable: true,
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
    [{ type: "place_gnd_port", positionNm: { x: 2 * GRID, y: 0 } }],
  ]);
});

type PinAt = {
  id: string; at: [number, number]; unit?: number; type?: string;
};

/** A part at the origin; `box` is its drawing in grid steps. */
function part(pins: PinAt[], box: [number, number, number, number]) {
  const [minX, minY, maxX, maxY] = box.map((value) => value * 1.27);
  return {
    id: "U1", reference: "U1", positionNm: { x: 0, y: 0 }, rotationDeg: 0,
    mirrored: false,
    symbol: { preview: { bounds: { minX, minY, maxX, maxY } } },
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

it("the space between two units of a part does not belong to it", async () => {
  await mount({
    parts: [
      part(
        [
          { id: "1", at: [-20, 0] }, { id: "2", at: [-10, 0] },
          { id: "3", at: [10, 0], unit: 2 }, { id: "4", at: [20, 0], unit: 2 },
        ],
        [-20, -4, 20, 4],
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
