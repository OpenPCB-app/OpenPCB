// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PcbBoardSettings } from "../../../../sdks";
import { PcbBoardPanel } from "./PcbBoardPanel";

const updateBoardSettings = vi.fn(async () => undefined);
const outline = { kind: "rect", widthMm: 50, heightMm: 30, centerMm: { x: 0, y: 0 } } as const;

let host: HTMLDivElement;
let root: Root;

function render(
  board: Partial<PcbBoardSettings> = {},
  workspace: { saving?: boolean; error?: string } = {},
) {
  const projection = {
    placements: [],
    netNames: {},
    warnings: [],
    board: {
      outline,
      layerCount: 2,
      fabricator: "jlcpcb_2l",
      solderMaskExpansionMm: 0.075,
      solderPasteExpansionMm: -0.05,
      ...board,
    },
  };
  return act(async () =>
    root.render(
      <PcbBoardPanel
        workspace={{ projection, saving: false, error: null, updateBoardSettings, ...workspace } as never}
        widthText="50"
        setWidthText={() => undefined}
        heightText="30"
        setHeightText={() => undefined}
        widthMm={50}
        heightMm={30}
        valid
        currentOutline={outline}
        outsideCount={0}
        onApplyOutline={() => undefined}
        onFitToParts={() => undefined}
        editMode={false}
        onToggleEditMode={() => undefined}
        onDrawShape={() => undefined}
        onImportDxf={() => undefined}
        onEditRules={() => undefined}
        canEditRules
      />,
    ),
  );
}

const field = <T extends HTMLInputElement | HTMLSelectElement>(label: string): T =>
  host.querySelector<T>(`[aria-label="${label}"]`)!;

const choose = (label: string, value: string) =>
  act(async () => {
    const select = field<HTMLSelectElement>(label);
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });

const type = (label: string, value: string) =>
  act(async () => {
    const input = field<HTMLInputElement>(label);
    input.focus();
    input.value = value;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  updateBoardSettings.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("saves each stackup and fabrication setting on its own", async () => {
  await choose("Copper layers", "4");
  await choose("Fabricator", "pcbway_std");
  await type("Mask expansion", "0.05");
  await type("Paste expansion", "-0.02");
  expect(updateBoardSettings.mock.calls).toEqual([
    [{ layerCount: 4 }],
    [{ fabricator: "pcbway_std" }],
    [{ solderMaskExpansionMm: 0.05 }],
    [{ solderPasteExpansionMm: -0.02 }],
  ]);
});

it("does not save an unchanged or unreadable value", async () => {
  await type("Mask expansion", "0.075");
  await type("Mask expansion", "thick");
  expect(field("Mask expansion").value).toBe("0.075");
  await type("Mask expansion", "");
  expect(field("Mask expansion").value).toBe("0.075");
  expect(updateBoardSettings).not.toHaveBeenCalled();
});

it("keeps showing the layer count of an imported board and what the board refused", async () => {
  await render({ layerCount: 6 }, { error: "Board settings rejected: In1.Cu carries 1 track" });
  const layers = field<HTMLSelectElement>("Copper layers");
  expect(layers.value).toBe("6");
  expect([...layers.options].map((option) => option.value)).toEqual(["2", "4", "6"]);
  expect(host.textContent).toContain("In1.Cu carries 1 track");
});

it("locks the controls while a change is saved", async () => {
  await render({}, { saving: true });
  for (const label of ["Copper layers", "Fabricator", "Mask expansion", "Paste expansion"]) {
    expect(field(label).disabled).toBe(true);
  }
});
