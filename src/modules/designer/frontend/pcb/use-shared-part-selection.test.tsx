// @vitest-environment happy-dom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PcbPlacedPart } from "../../../../sdks";
import { useSharedPartSelection } from "./use-shared-part-selection";

let root: Root;
let parts: Set<string>;
let onBoard: Set<string>;
let select: (ids: Set<string>) => void;
const board = (...ids: string[]) =>
  ids.map((id) => ({ id: `placement-${id}`, partId: id })) as PcbPlacedPart[];

/** The board editor; what it selects is kept outside it, as the editor shell does. */
function Editor({ placements }: { placements?: PcbPlacedPart[] }) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  onBoard = selected;
  select = setSelected;
  useSharedPartSelection({
    placements,
    selectedPlacementIds: selected,
    selectPlacements: setSelected,
    selectedPartIds: parts,
    onSelectedPartsChange: (next) => {
      parts = next;
    },
  });
  return null;
}
const show = (placements?: PcbPlacedPart[]) =>
  act(async () => root.render(<Editor placements={placements} />));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("selects on the board what was selected in the schematic, once the board is there", async () => {
  parts = new Set(["U1", "R1"]);
  await show();
  expect(parts).toEqual(new Set(["U1", "R1"]));
  await show(board("R1", "R2", "U1"));
  expect(onBoard).toEqual(new Set(["placement-R1", "placement-U1"]));
});

it("hands a selection made on the board back, an empty one too", async () => {
  parts = new Set(["U1"]);
  await show(board("R1", "U1"));
  await act(async () => select(new Set(["placement-R1"])));
  expect(parts).toEqual(new Set(["R1"]));
  await act(async () => select(new Set()));
  expect(parts).toEqual(new Set());
});

it("keeps a selected part that is not on the board until something else is selected", async () => {
  parts = new Set(["U9"]);
  await show(board("R1"));
  await show(board("R1", "R2"));
  expect(parts).toEqual(new Set(["U9"]));
  await act(async () => select(new Set(["placement-R2"])));
  expect(parts).toEqual(new Set(["R2"]));
});
