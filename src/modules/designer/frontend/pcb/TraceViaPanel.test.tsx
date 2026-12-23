// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PcbTrace, PcbVia } from "../../../../sdks";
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

test("a trace shows net, layer and length, and its width can be changed", async () => {
  await act(async () =>
    root.render(<TracePanel trace={trace} netName="GND" onUpdate={onUpdate} onDelete={onDelete} />),
  );
  expect(host.textContent).toContain("GND");
  expect(host.textContent).toContain("B.Cu");
  expect(host.textContent).toContain("5.00");
  await type("Width", "0.4");
  expect(onUpdate).toHaveBeenCalledExactlyOnceWith({ widthMm: 0.4 });
});

test("leaving the field without a change sends nothing", async () => {
  await act(async () =>
    root.render(<TracePanel trace={trace} netName="GND" onUpdate={onUpdate} onDelete={onDelete} />),
  );
  await type("Width", "0.25");
  expect(onUpdate).not.toHaveBeenCalled();
});

test("a via shows its size and both diameters can be changed", async () => {
  await act(async () =>
    root.render(<ViaPanel via={via} netName={null} onUpdate={onUpdate} onDelete={onDelete} />),
  );
  expect(host.textContent).toContain("No net");
  await type("Diameter", "0.6");
  await type("Drill", "0.3");
  expect(onUpdate.mock.calls).toEqual([[{ diameterMm: 0.6 }], [{ drillMm: 0.3 }]]);
});
