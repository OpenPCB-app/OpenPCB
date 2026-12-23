// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import type { PcbCopperLayerId } from "../../../../../sdks";
import { useAreaTools, type AreaToolsApi } from "./use-area-tools";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const RING = [
  { x: 0, y: 0 },
  { x: 10, y: 0 },
  { x: 10, y: 10 },
];
const NETS = { "net-1": "VIN", "net-2": "GND" };

function mount() {
  const addZone = vi.fn(async () => "zone-1");
  const addKeepout = vi.fn(async () => "keepout-1");
  const onPickLayer = vi.fn();
  const workspace = { addZone, addKeepout, updateZone: async () => true };
  let api!: AreaToolsApi;
  function Host({
    layer,
    netNames,
  }: {
    layer: PcbCopperLayerId;
    netNames: Record<string, string>;
  }) {
    api = useAreaTools({
      workspace,
      activeCopperLayer: layer,
      onPickLayer,
      layerCount: 2,
      netNames,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const show = (layer: PcbCopperLayerId, netNames = NETS as never): void =>
    act(() => root.render(<Host layer={layer} netNames={netNames} />));
  return { api: () => api, show, addZone, addKeepout, onPickLayer };
}

test("a zone is drawn on the layer that is active now, not on an earlier one", async () => {
  const t = mount();
  t.show("F.Cu", {} as never);
  t.show("B.Cu");
  expect(t.api().zoneOptions).toMatchObject({
    layer: "B.Cu",
    net: { netId: "net-2" },
  });
  await act(() => t.api().commit("zone", RING));
  expect(t.addZone).toHaveBeenCalledWith(
    expect.objectContaining({ layer: "B.Cu" }),
  );
});

test("picking the zone's layer changes the active layer", () => {
  const t = mount();
  t.show("F.Cu");
  act(() => t.api().setZoneOptions({ layer: "B.Cu" }));
  expect(t.onPickLayer).toHaveBeenCalledWith("B.Cu");
});

test("keepout layers picked by hand last until the tool changes", async () => {
  const t = mount();
  t.show("F.Cu");
  act(() => t.api().setKeepoutOptions({ layers: ["F.Cu", "B.Cu"] }));
  t.show("B.Cu");
  expect(t.api().keepoutOptions.layers).toEqual(["F.Cu", "B.Cu"]);
  act(() => t.api().reset());
  expect(t.api().keepoutOptions.layers).toEqual(["B.Cu"]);
  await act(() => t.api().commit("keepout", RING));
  expect(t.addKeepout).toHaveBeenCalledWith(
    expect.objectContaining({ layers: ["B.Cu"] }),
  );
});
