// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { PcbOverlayText } from "../../../../sdks";
import { OverlayTextPanel } from "./PcbSelectionInspector";

let host: HTMLDivElement;
let root: Root;
const onUpdate = vi.fn(async () => undefined);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onUpdate.mockClear();
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function render(layer: PcbOverlayText["layer"], mirror: boolean): Promise<void> {
  const text: PcbOverlayText = {
    id: "t", layer, mirror, positionMm: { x: 0, y: 0 }, text: "F7",
    fontSizeMm: 1, rotationDeg: 0, justify: "center", lockedAt: null,
  };
  await act(async () => root.render(
    <OverlayTextPanel text={text} onUpdate={onUpdate} onDelete={async () => undefined} />,
  ));
}

describe("OverlayTextPanel mirroring", () => {
  test("bottom text that is not mirrored is pointed out and can be mirrored", async () => {
    await render("B.SilkS", false);
    expect(host.querySelector("[role=status]")?.textContent).toBe(
      "This text will read backwards on the board. Turn on Mirrored.",
    );
    const box = host.querySelector<HTMLInputElement>("input[aria-label=Mirrored]")!;
    expect(box.checked).toBe(false);
    await act(async () => box.click());
    expect(onUpdate).toHaveBeenCalledWith({ mirror: true });
  });

  test.each([["B.SilkS", true], ["F.SilkS", false]] as const)("%s, mirrored %s: nothing to report", async (layer, mirror) => {
    await render(layer, mirror);
    expect(host.querySelector("[role=status]")).toBeNull();
  });
});
