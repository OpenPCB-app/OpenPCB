// @vitest-environment happy-dom
import React, { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  DesignerCommand,
  DesignerPcbProjection,
  PcbPlacedPart,
  PcbReferenceText,
} from "../../../../sdks";
import { TooltipProvider } from "../../../../shared/frontend/ui/tooltip";
import { withReferenceText } from "../../../../shared/rendering/pcb/reference-text";
import { PartNameControls, TidyNamesButton } from "./PcbReferenceTextControls";

let host: HTMLDivElement;
let root: Root;
const sent: DesignerCommand[] = [];
let accepted = true;
const onEdit = vi.fn(async (command: DesignerCommand) => {
  sent.push(command);
  return accepted;
});

const pad = (number: string, x: number) => ({
  id: `pad-${number}`, number, shape: "rect", centerMm: { x, y: 0 },
  widthMm: 0.8, heightMm: 1, rotationDeg: 0, layers: ["F.Cu", "F.Mask"],
});

function chip(id: string, x: number, y: number, referenceText?: PcbReferenceText): PcbPlacedPart {
  return withReferenceText({
    id, partId: id, componentId: "c", reference: id, positionMm: { x, y }, rotationDeg: 0,
    mirrored: false, layer: "F.Cu", referenceText,
    footprint: {
      footprintId: "chip", name: "chip", mountType: "smd", sourceHash: null,
      preview: {
        kind: "footprint", units: "mm", name: "chip", warnings: [],
        bounds: { x: -1.5, y: -0.75, width: 3, height: 1.5 },
        pads: [pad("1", -0.9), pad("2", 0.9)], graphics: [],
        labels: [{ id: "name", text: "REF**", at: { x: 0, y: 1.5 }, fontSizeMm: 1, rotationDeg: 0,
          anchorX: "center", anchorY: "middle", layer: "F.SilkS", role: "reference" }],
      },
    },
  } as unknown as PcbPlacedPart);
}

const board = (...placements: PcbPlacedPart[]) =>
  ({
    placements, freePads: [], freeHoles: [], vias: [], traces: [], overlayShapes: [], overlayTexts: [], padNets: {},
    board: {
      fabricator: "jlcpcb_2l", layerCount: 2, solderMaskExpansionMm: 0.05, cutouts: [],
      outline: { kind: "rect", widthMm: 40, heightMm: 30, centerMm: { x: 0, y: 0 } },
      designRules: {},
    },
  }) as unknown as DesignerPcbProjection;

const show = (element: ReactElement) => act(async () => root.render(element));
const partControls = (placement: PcbPlacedPart, viewedFromBottom = false) =>
  show(
    <TooltipProvider>
      <PartNameControls projection={board(placement)} placement={placement} viewedFromBottom={viewedFromBottom} onEdit={onEdit} />
    </TooltipProvider>,
  );
const control = <T extends HTMLElement>(label: string) =>
  host.querySelector<T>(`[aria-label="${label}"]`)!;
const press = (element: HTMLElement) => act(async () => element.click());
const lastText = () => {
  const command = sent.at(-1);
  return command?.type === "pcb_set_reference_texts" ? command.updates[0]!.text! : null;
};

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sent.length = 0;
  accepted = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("puts the name on the side that was pressed", async () => {
  await partControls(chip("R1", 5, 3));
  await press(control("Name below the part"));
  expect(lastText()!.atMm.y).toBeLessThan(-0.5);
  await press(control("Name left of the part"));
  expect(lastText()!.atMm.x).toBeLessThan(-1.3);
});

it("means the user's left when the board is viewed from the bottom", async () => {
  await partControls(chip("R1", 5, 3), true);
  await press(control("Name left of the part"));
  expect(lastText()!.atMm.x).toBeGreaterThan(1.3);
});

it("hides the name and prints it again where it was", async () => {
  await partControls(chip("R1", 0, 0));
  await press(control("Print the name on the board"));
  expect(lastText()).toEqual({ atMm: { x: 0, y: 1.5 }, rotationDeg: 0, hidden: true });
  await partControls(chip("R1", 0, 0, lastText()!));
  expect(control<HTMLInputElement>("Print the name on the board").checked).toBe(false);
  expect(control<HTMLButtonElement>("Name below the part").disabled).toBe(true);
  await press(control("Print the name on the board"));
  expect(lastText()).toEqual({ atMm: { x: 0, y: 1.5 }, rotationDeg: 0 });
});

it("tidies the whole board in one edit and says what it did", async () => {
  const crowd = [chip("R1", 0, 0), chip("R2", 0, 1.8), chip("R3", 0, 3.6)];
  await show(<TidyNamesButton projection={board(...crowd)} onEdit={onEdit} />);
  await press(host.querySelector("button")!);
  expect(sent).toHaveLength(1);
  expect(host.querySelector("[role=status]")!.textContent).toBe("2 names moved.");
});

it("says what it did only until the board changes again", async () => {
  const crowd = [chip("R1", 0, 0), chip("R2", 0, 1.8)];
  const shown = (revision: number) => ({ ...board(...crowd), designId: "a", revision });
  const status = () => host.querySelector("[role=status]")!.textContent;
  const button = (revision: number) => <TidyNamesButton projection={shown(revision)} onEdit={edit} />;
  // The editor shows the changed board before it reports success.
  const edit = async () => {
    root.render(button(2));
    await new Promise((done) => setTimeout(done, 5));
    return true;
  };
  await show(button(1));
  await act(async () => {
    host.querySelector("button")!.click();
    await new Promise((done) => setTimeout(done, 20));
  });
  expect(status()).toBe("1 name moved.");
  await show(button(3));
  expect(status()).toBe("");
});

it("changes nothing when all names can be read", async () => {
  await show(<TidyNamesButton projection={board(chip("R1", 0, 0))} onEdit={onEdit} />);
  await press(host.querySelector("button")!);
  expect(sent).toEqual([]);
  expect(host.querySelector("[role=status]")!.textContent).toBe("All names are easy to read.");
});

it("does not claim success when the edit was refused", async () => {
  accepted = false;
  await show(<TidyNamesButton projection={board(chip("R1", 0, 0), chip("R2", 0, 1.8))} onEdit={onEdit} />);
  await press(host.querySelector("button")!);
  expect(sent).toHaveLength(1);
  expect(host.querySelector("[role=status]")!.textContent).toBe("");
});
