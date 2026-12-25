// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  DesignerSchematicProjection,
  DesignerWire,
} from "../../../../../sdks";
import { WireInspectorPanel } from "./WireInspectorPanel";

const GRID = 1_270_000;
let host: HTMLDivElement;
let root: Root;
const dispatch = vi.fn(async (_command: unknown) => ({
  ok: true as const,
  revision: 1,
  createdEntityId: null,
}));
const setError = vi.fn();

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const wire = {
  id: "w",
  pointsNm: [
    { x: 0, y: 0 },
    { x: 2 * GRID, y: 0 },
    { x: 2 * GRID, y: 9 * GRID },
  ],
} as DesignerWire;

const show = (
  sheet: { nets?: unknown[]; labels?: unknown[]; primitives?: unknown[] } = {},
  patch: Partial<DesignerWire> = {},
) =>
  act(async () =>
    root.render(
      <WireInspectorPanel
        wire={{ ...wire, ...patch }}
        projection={
          { nets: [], labels: [], primitives: [], ...sheet } as unknown as DesignerSchematicProjection
        }
        dispatchCommand={dispatch}
        setError={setError}
      />,
    ),
  );
const net = (name: string, patch: object = {}) => ({
  id: "n", name, pinIds: [], wireIds: ["w"], labelIds: [], primitiveIds: [], ...patch,
});
const field = () => host.querySelector<HTMLInputElement>('input[aria-label="Net name"]');
const enter = async (text: string, key = "Enter") => {
  const input = field()!;
  input.focus();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
};

it("says why a wire is drawn in amber", async () => {
  await show({}, { routeStatus: "colliding" });
  expect(host.textContent).toContain("Shown in amber");
  await show();
  expect(host.textContent).not.toContain("amber");
});

it("a net without a name gets a label on the wire", async () => {
  await show({ nets: [net("Net_1", { autoNamed: true })] });
  expect(field()!.value).toBe("");
  expect(field()!.placeholder).toBe("Net_1");
  await enter("SDA", "Escape");
  await enter("  ");
  expect(dispatch).not.toHaveBeenCalled();
  await enter(" SDA ");
  expect(dispatch.mock.calls).toEqual([
    // On the wire, away from its ends, and on the grid.
    [{ type: "upsert_label", text: "SDA", positionNm: { x: 2 * GRID, y: 5 * GRID } }],
  ]);
});

it("a named net is renamed everywhere at once, so it stays one net", async () => {
  const at = { x: 0, y: 0 };
  await show({
    nets: [net("SDA", { labelIds: ["a", "b", "c"], primitiveIds: ["p"] })],
    labels: [
      { id: "a", text: "SDA", positionNm: at },
      { id: "b", text: "sda", positionNm: at },
      { id: "c", text: "OTHER", positionNm: at },
      { id: "far", text: "SDA", positionNm: at },
    ],
    primitives: [{ id: "p", kind: "net_portal", portalText: "SDA", positionNm: at }],
  });
  expect(field()!.value).toBe("SDA");
  await enter("SCL");
  expect(dispatch.mock.calls).toEqual([
    [
      {
        type: "batch_commands",
        commands: [
          { type: "upsert_label", labelId: "a", text: "SCL", positionNm: at },
          { type: "upsert_label", labelId: "b", text: "SCL", positionNm: at },
          { type: "update_primitive_text", primitiveId: "p", text: "SCL" },
        ],
      },
    ],
  ]);
});

it("a refused name is reported and taken back; ground cannot be renamed", async () => {
  await show({ nets: [net("Net_1", { autoNamed: true })] });
  dispatch.mockRejectedValueOnce(new Error("no"));
  await enter("SDA");
  expect(setError).toHaveBeenCalledWith("no");
  expect(field()!.value).toBe("");
  await show({
    nets: [net("GND", { primitiveIds: ["g"] })],
    primitives: [{ id: "g", kind: "gnd" }],
  });
  expect(field()).toBeNull();
  expect(host.textContent).toContain("GND");
});
