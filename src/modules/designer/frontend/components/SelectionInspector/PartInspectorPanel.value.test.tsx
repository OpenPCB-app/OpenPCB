// @vitest-environment happy-dom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  DesignerPlacedPart,
  DesignerSchematicProjection,
} from "../../../../../sdks";
import { MultiPartInspectorPanel } from "./MultiPartInspectorPanel";
import { PartInspectorPanel } from "./PartInspectorPanel";

let host: HTMLDivElement;
let root: Root;
let stored: DesignerPlacedPart;
const setError = vi.fn();
const dispatch = vi.fn();

/** Holds the part as the design would, so that every commit is read back. */
function Panel({ part }: { part: DesignerPlacedPart }) {
  const [current, setCurrent] = useState(part);
  stored = current;
  return (
    <PartInspectorPanel
      part={current}
      projection={{ nets: [] } as unknown as DesignerSchematicProjection}
      variants={[]}
      setError={setError}
      dispatchCommand={async (command) => {
        dispatch(command);
        const { value, propertiesJson } = command as Partial<DesignerPlacedPart>;
        setCurrent((before) => ({
          ...before,
          ...(value !== undefined && { value }),
          ...(propertiesJson !== undefined && { propertiesJson }),
        }));
      }}
    />
  );
}

const part = (reference: string, patch: Partial<DesignerPlacedPart> = {}) =>
  ({
    id: reference,
    componentId: "c",
    reference,
    value: "",
    rotationDeg: 0,
    positionNm: { x: 0, y: 0 },
    propertiesJson: {},
    pins: [],
    symbol: { name: "Symbol" },
    footprint: { name: "Footprint" },
    ...patch,
  }) as unknown as DesignerPlacedPart;

const show = (node: React.ReactElement) => act(async () => root.render(node));
const field = (label: string) =>
  host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;

async function enter(label: string, text: string): Promise<void> {
  const input = field(label);
  await act(async () => input.focus());
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it.each([
  ["R1", "1m", "1mΩ", "mΩ"],
  ["R1", "5mΩ", "5mΩ", "mΩ"],
  ["R1", "10mohm", "10mohm", "mΩ"],
  ["R1", "0.005", "0.005Ω", "Ω"],
  ["R1", "1M", "1MΩ", "MΩ"],
  ["R1", "1Meg", "1MΩ", "MΩ"],
  ["R1", "1MΩ", "1MΩ", "MΩ"],
  ["R1", "4k7", "4k7", "kΩ"],
  ["R1", "2R2", "2R2", "Ω"],
  ["R1", "0R1", "0R1", "Ω"],
  ["C1", "100n", "100nF", "nF"],
  ["C1", "1n5", "1n5", "nF"],
  ["C1", "100nF 50V", "100nF 50V", "nF"],
  ["L1", "10u", "10uH", "uH"],
])("%s: %s is stored as %s, read in %s", async (reference, typed, value, unit) => {
  await show(<Panel part={part(reference)} />);
  await enter("Value", typed);
  expect(stored.value).toBe(value);
  expect(field("Value").value).toBe(value);
  expect(stored.propertiesJson.valueStructured?.unit).toBe(unit);
  expect(setError).not.toHaveBeenCalled();
});

it.each([
  ["R1", "DNP"],
  ["R1", "10kohmz"],
  ["C1", "100"],
  ["RV1", "10k log"],
  ["RN1", "4x10k"],
  ["RT1", "NTC 10k"],
  ["RL1", "G5V-1"],
  ["CN1", "JST-PH-4"],
  ["CR1", "1N4148W"],
])("%s: %s is no quantity and is stored exactly as typed", async (reference, typed) => {
  await show(
    <Panel
      part={part(reference, {
        value: "10kΩ",
        propertiesJson: {
          manufacturer: "Yageo",
          valueStructured: { kind: "resistor", amount: 10, unit: "kΩ", tolerance: "1%" },
        },
      })}
    />,
  );
  await enter("Value", typed);
  expect(stored.value).toBe(typed);
  expect(stored.propertiesJson).toEqual({ manufacturer: "Yageo" });
  expect(setError).not.toHaveBeenCalled();
});

it("says so when the value of a resistor is no resistance", async () => {
  await show(<Panel part={part("R1", { value: "DNP" })} />);
  expect(host.textContent).toContain("Not read as a resistance. Kept as typed.");
  await enter("Value", "10k");
  expect(host.textContent).not.toContain("Not read as");
});

it("does not rewrite a value that was only looked at", async () => {
  await show(<Panel part={part("R1", { value: "10k" })} />);
  await enter("Value", "10k");
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps one tolerance, wherever it was typed", async () => {
  await show(<Panel part={part("R1")} />);
  await enter("Value", "10k 1%");
  expect(stored.value).toBe("10kΩ 1%");
  expect(field("Tolerance").value).toBe("1%");
  await enter("Tolerance", "0.1");
  expect(stored.value).toBe("10kΩ 0.1%");
  expect(field("Tolerance").value).toBe("0.1%");
  await enter("Value", "22k");
  expect(stored.value).toBe("22kΩ");
  expect(field("Tolerance").value).toBe("");
  await enter("Tolerance", "5%");
  expect(stored.value).toBe("22kΩ");
  expect(stored.propertiesJson.valueStructured?.tolerance).toBe("5%");
  await enter("Value", "47k");
  expect(stored.propertiesJson.valueStructured).toEqual({
    kind: "resistor", amount: 47, unit: "kΩ", tolerance: "5%",
  });
});

it("clears the tolerance for good when it was in the value text", async () => {
  await show(
    <Panel
      part={part("R1", {
        value: "10k 1%",
        propertiesJson: { valueStructured: { kind: "resistor", tolerance: "5%" } },
      })}
    />,
  );
  await enter("Tolerance", "");
  expect(stored.value).toBe("10kΩ");
  expect(field("Tolerance").value).toBe("");
});

it("keeps every edit made while an earlier one is still being saved", async () => {
  const sent: Array<Partial<DesignerPlacedPart>> = [];
  let answer!: () => void;
  const saved = new Promise<void>((resolve) => (answer = resolve));
  await show(
    <PartInspectorPanel
      part={part("R1", { value: "10k 1%" })}
      projection={{ nets: [] } as unknown as DesignerSchematicProjection}
      variants={[]}
      setError={setError}
      dispatchCommand={async (command) => {
        sent.push(command as Partial<DesignerPlacedPart>);
        await saved;
        return undefined as never;
      }}
    />,
  );
  await enter("Value", "22k 1%");
  await enter("Tolerance", "5%");
  await enter("MPN", "RC0603");
  const dnp = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => dnp.click());
  expect(dnp.checked).toBe(true);
  expect(sent.map(({ value }) => value)).toEqual(["22kΩ 1%", "22kΩ 5%", undefined, undefined]);
  expect(sent.at(-1)!.propertiesJson).toMatchObject({
    manufacturerPartNumber: "RC0603",
    dnp: true,
    valueStructured: { amount: 22 },
  });
  await act(async () => answer());
});

it("reads a value set on several parts the same way", async () => {
  const batch = (parts: DesignerPlacedPart[]) => (
    <MultiPartInspectorPanel parts={parts} dispatchCommand={dispatch} setError={setError} />
  );
  await show(batch([part("R1"), part("R2")]));
  await enter("Set Value (batch)", "5m");
  await show(batch([part("R1"), part("C2")]));
  await enter("Set Value (batch)", "5m");
  expect(dispatch.mock.calls.map(([command]) => command.value)).toEqual(["5mΩ", "5m"]);
});

it("keeps a part out of the BOM and the pick-and-place file separately", async () => {
  await show(<Panel part={part("TP1", { propertiesJson: { mpn: "X" } })} />);
  const box = (label: string) =>
    [...host.querySelectorAll("label")].find((node) => node.textContent === label)!
      .querySelector("input")!;
  await act(async () => box("Exclude from pick-and-place file").click());
  expect(stored.propertiesJson).toEqual({ mpn: "X", excludeFromPosition: true });
  expect(box("Exclude from pick-and-place file").checked).toBe(true);
  expect(box("Exclude from BOM").checked).toBe(false);
  await act(async () => box("Exclude from BOM").click());
  expect(stored.propertiesJson).toEqual({ mpn: "X", excludeFromPosition: true, excludeFromBom: true });
  await act(async () => box("Exclude from pick-and-place file").click());
  expect(stored.propertiesJson).toEqual({ mpn: "X", excludeFromPosition: false, excludeFromBom: true });
});

it("the Mirrored box mirrors the part", async () => {
  await show(<Panel part={part("U1")} />);
  await act(async () => field("Mirrored").click());
  expect(dispatch).toHaveBeenLastCalledWith({ type: "mirror_part", partId: "U1", mirrored: true });
});
