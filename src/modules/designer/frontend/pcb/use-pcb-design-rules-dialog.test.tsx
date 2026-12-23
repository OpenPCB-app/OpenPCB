// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  DesignerPcbProjection,
  PcbBoardSettings,
  PcbLengthMatchGroup,
} from "../../../../sdks";
import { usePcbDesignRulesDialog } from "./use-pcb-design-rules-dialog";

const api = vi.hoisted(() => ({ dispatch: vi.fn(), getPcbProjection: vi.fn() }));
vi.mock("../api", () => ({ createDesignerApi: () => api }));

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

const projection = (revision: number, thicknessMm = 1.6) =>
  ({
    designId: "a",
    revision,
    netNames: {},
    board: { ...board, boardThicknessMm: thicknessMm },
  }) as unknown as DesignerPcbProjection;
const conflict = {
  ok: false,
  code: "REVISION_CONFLICT",
  message: "",
  conflict: { expected: 1, actual: 2 },
};

let host: HTMLDivElement;
let root: Root;
let rules: ReturnType<typeof usePcbDesignRulesDialog>;

function Host({ current, designId = "a" }: { current: DesignerPcbProjection; designId?: string }) {
  rules = usePcbDesignRulesDialog({
    moduleId: "designer",
    designId,
    sessionId: "s",
    projection: current,
  });
  return rules.dialog;
}
const render = (current: DesignerPcbProjection, designId?: string) =>
  act(async () => root.render(<Host current={current} designId={designId} />));
const nameInput = () =>
  host.querySelector<HTMLInputElement>('input[aria-label="Group name"]');
const typeName = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(nameInput(), value);
    nameInput()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
const save = () =>
  act(async () => {
    [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim().startsWith("Save"))!
      .click();
  });
const sent = () =>
  api.dispatch.mock.calls.map(([, envelope]) => [
    envelope.baseRevision,
    envelope.command.lengthMatchGroups[0].name,
  ]);

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render(projection(1));
  await act(async () => rules.open());
  await typeName("Typed");
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("keeps typed values through a refresh and saves on the revision it was opened on", async () => {
  await render(projection(2, 0.8));
  expect(nameInput()?.value).toBe("Typed");
  api.dispatch.mockResolvedValueOnce(conflict);
  api.getPcbProjection.mockResolvedValueOnce(projection(2, 0.8));
  await save();
  expect(sent()).toEqual([[1, "Typed"]]);
  expect(host.textContent).toContain("Design rules were changed elsewhere");
  expect(nameInput()?.value).toBe("Typed");

  // Told about the newer rules, saving again is the user's decision to replace them.
  api.dispatch.mockResolvedValueOnce({ ok: true, revision: 3 });
  await save();
  expect(sent()).toEqual([[1, "Typed"], [2, "Typed"]]);
  expect(nameInput()).toBeNull();
});

it("saves through a conflict that did not touch the rules", async () => {
  api.dispatch
    .mockResolvedValueOnce(conflict)
    .mockResolvedValueOnce({ ok: true, revision: 3 });
  api.getPcbProjection.mockResolvedValueOnce(projection(2));
  await save();
  expect(sent()).toEqual([[1, "Typed"], [2, "Typed"]]);
  expect(nameInput()).toBeNull();
});

it("closes when another design is shown", async () => {
  await render(projection(1), "b");
  expect(nameInput()).toBeNull();
});
