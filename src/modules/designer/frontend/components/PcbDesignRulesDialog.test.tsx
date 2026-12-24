// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PcbBoardSettings, PcbLengthMatchGroup, PcbNetClass } from "../../../../sdks";
import { PcbDesignRulesDialog } from "./PcbDesignRulesDialog";

const group: PcbLengthMatchGroup = {
  id: "length-group-1",
  name: "Clock pair",
  netIds: ["net-a", "net-b"],
  target: { kind: "absolute", mm: 42 },
  toleranceMm: 0.2,
};

const board: PcbBoardSettings = {
  outline: { kind: "rect", widthMm: 100, heightMm: 80, centerMm: { x: 0, y: 0 } },
  activeLayer: "F.Cu",
  visibleLayers: ["F.Cu", "B.Cu"],
  designRules: {
    clearance: {
      traceToTraceMm: 0.2,
      traceToPadMm: 0.25,
      padToPadMm: 0.25,
      traceToViaMm: 0.25,
      viaToViaMm: 0.3,
      copperToBoardEdgeMm: 0.5,
    },
    minimums: {
      traceWidthMm: 0.2,
      drillSizeMm: 0.4,
      annularRingMm: 0.2,
      viaDiameterMm: 0.8,
      viaDrillMm: 0.4,
    },
  },
  netClasses: [],
  lengthMatchGroups: [group],
  tracePresets: [0.25],
  fabricator: "custom",
  layerCount: 2,
  displayMode: "normal",
  solderMaskExpansionMm: 0.05,
  solderPasteExpansionMm: -0.05,
  updatedAt: "2026-10-22T00:00:00.000Z",
};

let host: HTMLDivElement;
let root: Root;
let onSave: ReturnType<typeof vi.fn>;
let onClose: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  onSave = vi.fn(async () => undefined);
  onClose = vi.fn();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test("blank name blocks save; restoring name forwards full group unchanged", async () => {
  await act(async () =>
    root.render(
      <PcbDesignRulesDialog
        open
        board={board}
        onClose={onClose}
        onSave={onSave}
      />,
    ),
  );
  const nameInput = host.querySelector<HTMLInputElement>(
    'input[aria-label="Group name"]',
  );
  expect(nameInput).not.toBeNull();

  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
      ?.set?.call(nameInput, "");
    nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Save & re-run DRC"))
      ?.click();
  });

  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    "Length match group name cannot be blank.",
  );
  expect(onSave).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();

  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
      ?.set?.call(nameInput, group.name);
    nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Save & re-run DRC"))
      ?.click();
  });

  expect(onSave).toHaveBeenCalledTimes(1);
  expect(onSave.mock.calls[0]?.[0].lengthMatchGroups).toEqual([group]);
  expect(onClose).toHaveBeenCalledTimes(1);
});

const power: PcbNetClass = {
  id: "power",
  name: "Power",
  traceWidthMm: 0.5,
  clearanceMm: 0.2,
  viaDiameterMm: 0.8,
  viaDrillMm: 0.4,
  color: "#fff",
  defaultViaProtection: "none",
};

/** Opens the dialog on one class and returns helpers to type and save. */
async function openOn(
  netClass: PcbNetClass,
  electrical?: PcbBoardSettings["designRules"]["electrical"],
  fabricator: PcbBoardSettings["fabricator"] = "custom",
) {
  await act(async () =>
    root.render(
      <PcbDesignRulesDialog
        open
        board={{
          ...board,
          fabricator,
          designRules: { ...board.designRules, ...(electrical ? { electrical } : {}) },
          netClasses: [netClass],
        }}
        onClose={onClose}
        onSave={onSave}
      />,
    ),
  );
  const field = (label: string) =>
    [...host.querySelectorAll("label")]
      .find((node) => node.querySelector("span")?.textContent === label)!
      .querySelector("input")!;
  const type = async (label: string, value: string) => {
    const input = field(label);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
        ?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const save = async () => {
    onSave.mockClear();
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("Save & re-run DRC"))!
        .click(),
    );
    return onSave.mock.calls[0]?.[0];
  };
  return { field, type, save };
}

test("a class takes a current and a constant voltage, and both can be removed", async () => {
  const { type, save } = await openOn(power);
  await type("current", "3");
  await type("voltage", "-12");
  expect((await save()).netClasses).toEqual([{ ...power, currentA: 3, voltageV: -12 }]);
  await type("current", "");
  await type("voltage", "");
  expect((await save()).netClasses).toEqual([power]);
});

test("a varying voltage is a range, shown and saved with both ends", async () => {
  const { field, type, save } = await openOn({ ...power, voltageMinV: -325, voltageMaxV: 325 });
  expect(field("voltage").value).toBe("-325");
  expect(field("to").value).toBe("325");
  await type("voltage", "-170");
  await type("to", "170");
  expect((await save()).netClasses).toEqual([{ ...power, voltageMinV: -170, voltageMaxV: 170 }]);
  await type("to", "");
  expect((await save()).netClasses).toEqual([{ ...power, voltageV: -170 }]);
});

test.each([
  [{ current: "0" }, "Power: enter a current above 0 A, or leave it empty."],
  [{ to: "325" }, "Power: enter the lowest voltage first, then the highest."],
  [{ voltage: "5", to: "-5" }, "Power: enter the lowest voltage first, then the highest."],
  [{ inner: "0" }, "Enter a copper weight above 0 oz, or leave it empty."],
])("%o is not saved", async (typed, message) => {
  const { type, save } = await openOn(power);
  for (const [label, value] of Object.entries(typed)) await type(label, value!);
  expect(await save()).toBeUndefined();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
});

test("the inner weight left empty shows what the fabricator builds", async () => {
  const { field } = await openOn(power, { copperWeightOz: 2 }, "jlcpcb_4l");
  expect(field("inner").placeholder).toBe("0.5");
});

test("copper weights are saved beside the other electrical rules", async () => {
  const { field, type, save } = await openOn(power, { tempRiseC: 20, copperWeightOz: 2 });
  expect(field("outer").value).toBe("2");
  // The outer weight says nothing about the inner layers.
  expect(field("inner").placeholder).toBe("1");
  await type("outer", "");
  await type("inner", "0.5");
  expect((await save()).designRules.electrical).toEqual({
    tempRiseC: 20,
    copperWeightOz: null,
    innerCopperWeightOz: 0.5,
  });
});
