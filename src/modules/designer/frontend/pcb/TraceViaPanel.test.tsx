// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { DesignerPcbProjection, PcbTrace, PcbVia } from "../../../../sdks";
import { PcbPropertiesPanel } from "./PcbPropertiesPanel";
import { TracePanel, ViaPanel } from "./PcbSelectionInspector";

const trace: PcbTrace = {
  id: "t",
  netId: "gnd",
  netClassId: "gnd",
  layer: "B.Cu",
  widthMm: 0.25,
  pointsNm: [
    { x: 0, y: 0 },
    { x: 3_000_000, y: 4_000_000 },
  ],
  segmentMode: "manhattan-45",
};
const via: PcbVia = {
  id: "v",
  netId: null,
  netClassId: "default",
  centerMm: { x: 0, y: 0 },
  diameterMm: 0.8,
  drillMm: 0.4,
  fromLayer: "F.Cu",
  toLayer: "B.Cu",
  viaType: "through",
  protection: "tented",
  provenance: "route",
};
const nets = [
  { id: "gnd", name: "GND" },
  { id: "vcc", name: "VCC" },
];
const onUpdate = vi.fn(async () => true);
const onDelete = vi.fn(async () => {});
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onUpdate.mockClear();
  onDelete.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function type(label: string, value: string): Promise<void> {
  const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.blur());
}

const netSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="Net"]')!;
const shownNet = () => netSelect().selectedOptions[0]?.textContent;
async function pickNet(value: string): Promise<void> {
  await act(async () => {
    netSelect().value = value;
    netSelect().dispatchEvent(new Event("change", { bubbles: true }));
  });
}

test("a trace shows net, layer and length, and its width can be changed", async () => {
  await act(async () =>
    root.render(<TracePanel trace={trace} nets={nets} onUpdate={onUpdate} onDelete={onDelete} />),
  );
  expect(shownNet()).toBe("GND");
  // One name per layer; the file name of the layer is in the tooltip.
  expect(host.textContent).toContain("Bottom Copper");
  expect(host.textContent).not.toContain("B.Cu");
  expect(host.querySelector('[title*="B.Cu"]')).not.toBeNull();
  expect(host.textContent).toContain("5.00");
  await type("Width", "0.4");
  expect(onUpdate).toHaveBeenCalledExactlyOnceWith({ widthMm: 0.4 });
});

test("leaving the field without a change sends nothing", async () => {
  await act(async () =>
    root.render(<TracePanel trace={trace} nets={nets} onUpdate={onUpdate} onDelete={onDelete} />),
  );
  await type("Width", "0.25");
  expect(onUpdate).not.toHaveBeenCalled();
});

test("a via shows its size and both diameters can be changed", async () => {
  await act(async () =>
    root.render(<ViaPanel via={via} nets={nets} onUpdate={onUpdate} onDelete={onDelete} />),
  );
  expect(shownNet()).toBe("No net");
  await type("Diameter", "0.6");
  await type("Drill", "0.3");
  expect(onUpdate.mock.calls).toEqual([[{ diameterMm: 0.6 }], [{ drillMm: 0.3 }]]);
});

test("a trace and a via can be put on another net, or on none", async () => {
  await act(async () =>
    root.render(<TracePanel trace={trace} nets={nets} onUpdate={onUpdate} onDelete={onDelete} />),
  );
  await pickNet("");
  await act(async () =>
    root.render(<ViaPanel via={via} nets={nets} onUpdate={onUpdate} onDelete={onDelete} />),
  );
  await pickNet("vcc");
  expect(onUpdate.mock.calls).toEqual([[{ netId: null }], [{ netId: "vcc" }]]);
});

describe("several traces and vias", () => {
  const onChangeCopperNet = vi.fn(async () => true);
  async function select(ids: { traceIds?: string[]; viaIds?: string[]; placementIds?: string[] }): Promise<void> {
    onChangeCopperNet.mockClear();
    const unused = vi.fn(async () => {});
    await act(async () =>
      root.render(
        <PcbPropertiesPanel
          selection={{
            placementIds: new Set(ids.placementIds),
            traceIds: new Set(ids.traceIds),
            viaIds: new Set(ids.viaIds),
          }}
          projection={
            {
              traces: [trace, { ...trace, id: "t2" }],
              vias: [via],
              placements: [],
              netNames: {},
            } as unknown as DesignerPcbProjection
          }
          boardPanel={null}
          inspectorSelection={{ kind: "trace", trace }}
          partValues={new Map()}
          nets={nets}
          onChangeCopperNet={onChangeCopperNet}
          onUpdateTrace={onUpdate}
          onUpdateVia={onUpdate}
          onDeleteTrace={unused}
          onDeleteVia={unused}
          onUpdateFreeHole={unused}
          onDeleteFreeHole={unused}
          onUpdateFreePad={unused}
          onDeleteFreePad={unused}
          onUpdateOverlayText={unused}
          onDeleteOverlayText={unused}
          onUpdateZone={unused}
          onDeleteZone={unused}
          onUpdateKeepout={unused}
          onDeleteKeepout={unused}
        />,
      ),
    );
  }

  test("show their common net and move to another one together", async () => {
    await select({ traceIds: ["t", "t2"] });
    expect(shownNet()).toBe("GND");
    await pickNet("vcc");
    expect(onChangeCopperNet).toHaveBeenCalledExactlyOnceWith(
      { traces: [trace, { ...trace, id: "t2" }], vias: [] },
      "vcc",
    );
  });

  test("say so when they are on several nets", async () => {
    await select({ traceIds: ["t"], viaIds: ["v"] });
    expect(shownNet()).toBe("Several nets");
    await pickNet("gnd");
    expect(onChangeCopperNet).toHaveBeenCalledExactlyOnceWith({ traces: [trace], vias: [via] }, "gnd");
  });

  test("a selection with a part in it has no net", async () => {
    await select({ traceIds: ["t"], placementIds: ["p"] });
    expect(netSelect()).toBeNull();
  });
});
