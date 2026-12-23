// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { DxfLoopCandidate } from "../../../backend/import/dxf/to-outline";
import { DxfImportModal } from "./DxfImportModal";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function open(loopCount: number): Promise<void> {
  const loops = Array.from({ length: loopCount }, (_, index) => ({
    index, role: index === 0 ? "outer" : "inner", segmentCount: 4, areaMm2: 1,
    widthMm: 1, heightMm: 1, valid: true, errors: [], outline: {},
  })) as unknown as DxfLoopCandidate[];
  vi.stubGlobal("fetch", async () => Response.json({
    data: { result: { loops, layers: [], unitScaleMm: 1, detectedUnits: "mm", openChainCount: 0, diagnostics: [] } },
  }));
  await act(async () => root.render(<DxfImportModal backendURL="" onApply={vi.fn()} onClose={vi.fn()} />));
  const input = host.querySelector<HTMLInputElement>("input[type=file]")!;
  Object.defineProperty(input, "files", { value: [new File(["dxf"], "board.dxf")] });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("holes and windows that are left out are announced", async () => {
  await open(5);
  expect(host.querySelector("[role=status]")?.textContent).toBe(
    "4 other loops will not be imported. Add mounting holes with the Hole tool.",
  );
});

test("a drawing with one loop needs no notice", async () => {
  await open(1);
  expect(host.textContent).toContain("Loop 1");
  expect(host.querySelector("[role=status]")).toBeNull();
});
