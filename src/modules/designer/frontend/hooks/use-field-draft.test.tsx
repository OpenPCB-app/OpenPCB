// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BomLine,
  DesignerDesignSummary,
  DesignerLabel,
  DesignerPlacedPart,
  DesignerSchematicProjection,
} from "../../../../sdks";
import { DesignerBomView } from "../components/DesignerBomView";
import { DesignTabs } from "../components/DesignTabs";
import { SelectionInspector } from "../components/SelectionInspector/SelectionInspector";
import { useFieldDraft } from "./use-field-draft";

const api = vi.hoisted(() => ({ getBom: vi.fn(), updateBomOverride: vi.fn() }));
vi.mock("../api", () => ({ createDesignerApi: () => api }));

let host: HTMLDivElement;
let root: Root;
let draft: ReturnType<typeof useFieldDraft>;

function Field({ stored, owner }: { stored: string; owner: string }) {
  draft = useFieldDraft(stored, owner);
  return null;
}
const render = (node: React.ReactElement) => act(async () => root.render(node));
const field = (selector: string) => host.querySelector<HTMLInputElement>(selector)!;
const type = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("follows the stored value until something is typed, and again once it is settled", async () => {
  await render(<Field stored="1" owner="a" />);
  await render(<Field stored="2" owner="a" />);
  expect(draft[0]).toBe("2");
  await act(async () => draft[2]("typed"));
  await render(<Field stored="3" owner="a" />);
  expect(draft[0]).toBe("typed");
  await act(async () => draft[1]("typed"));
  await render(<Field stored="4" owner="a" />);
  expect(draft[0]).toBe("4");
});

it("drops typed text when it would land on another object", async () => {
  await render(<Field stored="1" owner="a" />);
  await act(async () => draft[2]("typed"));
  await render(<Field stored="1" owner="b" />);
  expect(draft[0]).toBe("1");
});

const inspector = (selection: React.ComponentProps<typeof SelectionInspector>["selection"]) => (
  <SelectionInspector
    selection={selection}
    projection={{ designId: "a", revision: 1, parts: [], wires: [], labels: [], nets: [], primitives: [], junctions: [] } as DesignerSchematicProjection}
    variants={[]}
    dispatchCommand={vi.fn()}
    setError={vi.fn()}
    onClose={vi.fn()}
  />
);
const part = (value: string, x: number) =>
  ({
    id: "p1", componentId: "c1", reference: "R1", value, rotationDeg: 0,
    positionNm: { x, y: 0 }, propertiesJson: {}, pins: [],
    symbol: {}, footprint: {},
  }) as unknown as DesignerPlacedPart;

it("keeps what is typed in the part panel when the part changes elsewhere", async () => {
  await render(inspector({ kind: "part", part: part("10k", 0) }));
  const value = field('input[aria-label="Value"]');
  await type(value, "4k7");
  await render(inspector({ kind: "part", part: part("22k", 5_000_000) }));
  expect(value.value).toBe("4k7");
});

it("keeps what is typed in the label panel when the label changes elsewhere", async () => {
  const label = (text: string) =>
    ({ id: "l1", text, positionNm: { x: 0, y: 0 } }) as unknown as DesignerLabel;
  await render(inspector({ kind: "label", label: label("VCC") }));
  const text = field("input");
  await type(text, "VDD");
  await render(inspector({ kind: "label", label: label("VBUS") }));
  expect(text.value).toBe("VDD");
});

const row = (patch: Partial<BomLine>) =>
  ({
    id: "line-1", refs: [{ refdes: "R1", partId: "p1", placementId: null, pcbLayer: null, dnp: false }],
    refdesList: "R1", value: "10k", footprint: "0402", description: null, quantity: 1,
    manufacturer: null, manufacturerPartNumber: null, lcscPartNumber: null, supplier: null,
    unitPrice: null, currency: null, dnp: false, assemblySide: null, notes: null, warnings: [], ...patch,
  }) as unknown as BomLine;

it("keeps edited BOM fields, and takes the others, when the BOM reloads", async () => {
  vi.useFakeTimers();
  const view = (revision: number) => (
    <DesignerBomView moduleId="designer" designId="a" revision={revision} onShowSchematic={vi.fn()} onShowPcb={vi.fn()} />
  );
  api.getBom.mockResolvedValueOnce({ rows: [row({})], summary: {}, warnings: [] });
  await render(view(1));
  const labelled = (name: string) => field(`input[aria-label="${name}"]`);
  await type(labelled("Manufacturer"), "Typed");
  api.getBom.mockResolvedValueOnce({ rows: [row({ supplier: "Elsewhere" })], summary: {}, warnings: [] });
  await render(view(2));
  expect(labelled("Manufacturer").value).toBe("Typed");
  expect(labelled("Supplier").value).toBe("Elsewhere");
  api.updateBomOverride.mockResolvedValue({ bom: null });
  await act(async () => vi.advanceTimersByTimeAsync(700));
  expect(api.updateBomOverride.mock.calls[0]![2]).toEqual({ manufacturer: "Typed" });
});

it("does not undo a rename made elsewhere when tab renaming ends without a change", async () => {
  const onRename = vi.fn();
  const tabs = (name: string) => (
    <DesignTabs
      designs={[{ id: "a", name, revision: 1 } as DesignerDesignSummary]}
      openDesignIds={["a"]}
      activeDesignId="a"
      creatingDesign={false}
      onActivate={vi.fn()}
      onClose={vi.fn()}
      onCloseOthers={vi.fn()}
      onCloseAll={vi.fn()}
      onRename={onRename}
      onReorder={vi.fn()}
      onCreate={vi.fn()}
    />
  );
  await render(tabs("Before"));
  const tab = [...host.querySelectorAll("span")].find((node) => node.textContent === "Before")!;
  await act(async () => void tab.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  await render(tabs("Elsewhere"));
  await act(async () => void field("input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(onRename).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Elsewhere");
});

it.each([
  ["MPN", { manufacturerPartNumber: "LM358" }, "", "LM358"],
  ["Currency", { currency: "USD" }, "eur", "EUR"],
])("saves %s once when the stored value differs from the typed text", async (label, before, typed, stored) => {
  vi.useFakeTimers();
  api.getBom.mockResolvedValue({ rows: [row(before)], summary: {}, warnings: [] });
  const after = label === "Currency" ? { currency: stored } : before;
  api.updateBomOverride.mockImplementation(async () => ({ bom: { rows: [row(after)], summary: {}, warnings: [] } }));
  await render(<DesignerBomView moduleId="designer" designId="a" revision={1} onShowSchematic={vi.fn()} onShowPcb={vi.fn()} />);
  const input = field(`input[aria-label="${label}"]`);
  await type(input, typed);
  for (let i = 0; i < 6; i += 1) await act(async () => vi.advanceTimersByTimeAsync(700));
  expect(api.updateBomOverride).toHaveBeenCalledTimes(1);
  expect(input.value).toBe(stored);
});

describe("BOM editor", () => {
  const ref = (refdes: string, partId: string) => ({ refdes, partId, placementId: null, pcbLayer: null, dnp: false });
  const line = (refs: ReturnType<typeof ref>[], patch: Partial<BomLine> = {}) =>
    row({ id: refs.map((r) => r.refdes).join("_"), refs, refdesList: refs.map((r) => r.refdes).join(","), ...patch });
  const bom = (rows: BomLine[], revision = 1) => ({ designId: "a", rows, revision, summary: {}, warnings: [] });
  const view = (revision: number, designId = "a") => (
    <DesignerBomView moduleId="designer" designId={designId} revision={revision} onShowSchematic={vi.fn()} onShowPcb={vi.fn()} />
  );
  const labelled = (name: string) => field(`input[aria-label="${name}"]`);
  const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  const pending = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => ([resolve, reject] = [yes, no]));
    return { promise, resolve, reject };
  };
  beforeEach(() => {
    vi.useFakeTimers();
    api.updateBomOverride.mockResolvedValue({ bom: null });
  });

  it("never carries unsaved text to the same reference in another design", async () => {
    api.getBom.mockImplementation(async (id: string) => bom([line([ref("R1", `${id}-r1`)])]));
    await render(view(1));
    await type(labelled("Supplier"), "OnlyInA");
    api.getBom.mockReturnValueOnce(pending().promise);
    await render(view(1, "b"));
    expect(labelled("Supplier")).toBeNull();
    await render(view(2, "b"));
    expect(labelled("Supplier").value).toBe("");
    await wait(2000);
    expect(api.updateBomOverride.mock.calls).toEqual([["a", "R1", { supplier: "OnlyInA" }, "a-r1"]]);
  });

  it("never carries unsaved text to another part that took the reference", async () => {
    api.getBom.mockResolvedValueOnce(bom([line([ref("R1", "old")])]));
    await render(view(1));
    await type(labelled("Supplier"), "ForOld");
    api.getBom.mockResolvedValueOnce(bom([line([ref("R1", "new")])], 2));
    await render(view(2));
    expect(labelled("Supplier").value).toBe("");
    await wait(2000);
    expect(api.updateBomOverride).not.toHaveBeenCalled();
  });

  it("stays on the part being edited when others join its line", async () => {
    const c1 = line([ref("C1", "c1")]);
    api.getBom.mockResolvedValueOnce(bom([c1, line([ref("R1", "r1"), ref("R2", "r2")])]));
    await render(view(1));
    await act(async () => void [...host.querySelectorAll("*")].find((node) => node.children.length === 0 && node.textContent === "R1,R2")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const input = labelled("Manufacturer");
    await type(input, "Yag");
    api.getBom.mockResolvedValueOnce(bom([c1, line([ref("R0", "r0"), ref("R1", "r1"), ref("R2", "r2")])], 2));
    await render(view(2));
    expect(labelled("Manufacturer")).toBe(input);
    expect(input.value).toBe("Yag");
    await type(input, "Yageo");
    await wait(700);
    expect(api.updateBomOverride.mock.calls.map((call) => [call[1], call[2].manufacturer, call[3]])).toEqual([["R1", "Yageo", "r1"]]);
  });

  it("keeps text typed during a slow save, and saves one at a time", async () => {
    api.getBom.mockResolvedValue(bom([line([ref("R1", "r1")])]));
    await render(view(1));
    const saves = [pending<object>(), pending<object>(), pending<object>()];
    for (const save of saves) api.updateBomOverride.mockReturnValueOnce(save.promise);
    const answer = (index: number) => {
      const stored = Object.assign({}, ...api.updateBomOverride.mock.calls.slice(0, index + 1).map((call) => call[2]));
      return act(async () => saves[index]!.resolve({ bom: bom([line([ref("R1", "r1")], stored)]) }));
    };
    await type(labelled("Manufacturer"), "A");
    await wait(700);
    await type(labelled("Supplier"), "S");
    await wait(2000);
    expect(api.updateBomOverride).toHaveBeenCalledTimes(1);
    await answer(0);
    expect(labelled("Supplier").value).toBe("S");
    await wait(700);
    await type(labelled("Supplier"), "S2");
    await answer(1);
    expect(labelled("Supplier").value).toBe("S2");
    await wait(700);
    await answer(2);
    expect(api.updateBomOverride.mock.calls.map((call) => call[2])).toEqual([
      { manufacturer: "A" }, { supplier: "S" }, { supplier: "S2" },
    ]);
    await wait(3000);
    expect(api.updateBomOverride).toHaveBeenCalledTimes(3);
  });

  it("saves the old value again when it is typed back during a save", async () => {
    api.getBom.mockResolvedValue(bom([line([ref("R1", "r1")], { manufacturer: "Old" })]));
    await render(view(1));
    const save = pending<object>();
    api.updateBomOverride
      .mockReturnValueOnce(save.promise)
      .mockResolvedValueOnce({ bom: bom([line([ref("R1", "r1")], { manufacturer: "Old" })]) });
    await type(labelled("Manufacturer"), "New");
    await wait(700);
    await type(labelled("Manufacturer"), "Old");
    await act(async () => save.resolve({ bom: bom([line([ref("R1", "r1")], { manufacturer: "New" })]) }));
    await wait(700);
    expect(labelled("Manufacturer").value).toBe("Old");
    expect(api.updateBomOverride.mock.calls.map((call) => call[2].manufacturer)).toEqual(["New", "Old"]);
  });

  it("keeps text whose save failed, and does not retry in a loop", async () => {
    api.getBom.mockImplementation(async () => bom([line([ref("R1", "r1")])]));
    await render(view(1));
    const save = pending<object>();
    api.updateBomOverride.mockReturnValueOnce(save.promise).mockRejectedValue(new Error("refused"));
    await type(labelled("Manufacturer"), "A");
    await wait(700);
    await act(async () => save.reject(new Error("refused")));
    await wait(5000);
    expect(api.updateBomOverride).toHaveBeenCalledTimes(1);
    expect(labelled("Manufacturer").value).toBe("A");
    expect(host.textContent).toContain("Autosave failed");
    await render(view(2));
    await wait(5000);
    expect(labelled("Manufacturer").value).toBe("A");
    expect(api.updateBomOverride).toHaveBeenCalledTimes(2);
  });

  it("does not bring old values back from a BOM read before the save", async () => {
    api.getBom.mockResolvedValueOnce(bom([line([ref("R1", "r1")])]));
    await render(view(1));
    const early = pending<object>();
    api.getBom.mockReturnValueOnce(early.promise);
    await type(labelled("Manufacturer"), "A");
    await render(view(2));
    api.updateBomOverride.mockResolvedValueOnce({ bom: bom([line([ref("R1", "r1")], { manufacturer: "A" })], 2) });
    await wait(700);
    await act(async () => early.resolve(bom([line([ref("R1", "r1")])], 2)));
    expect(labelled("Manufacturer").value).toBe("A");
  });

  /** A backend that stores what it is sent, per part. */
  const backend = (parts: Record<string, string>, groups = [Object.keys(parts)]) => {
    const own: Record<string, Partial<BomLine>> = Object.fromEntries(Object.keys(parts).map((id) => [id, {}]));
    let revision = 1;
    const read = () => bom(groups.map((ids) => {
      const shown = own[ids[0]!]!;
      return line(ids.map((id) => ({ ...ref(parts[id]!, id), dnp: own[id]!.dnp ?? false, differs: { supplier: null, manufacturer: null, ...own[id] } } as never)), shown);
    }), revision);
    api.getBom.mockImplementation(async () => read());
    api.updateBomOverride.mockImplementation(async (_design: string, _refdes: string, patch: object, id: string) => {
      Object.assign(own[id]!, patch);
      return { bom: read() };
    });
    return { own, reload: (change: () => void) => { change(); revision += 1; return render(view(revision)); } };
  };
  const click = (text: string) =>
    act(async () => void [...host.querySelectorAll("*")].find((node) => node.children.length === 0 && node.textContent === text)!.dispatchEvent(new MouseEvent("click", { bubbles: true })));

  it("shows and keeps the edited part's own values when its line shows another part's", async () => {
    const { own } = backend({ c77: "C77", c2: "C2" }, [["c77", "c2"]]);
    own.c2!.supplier = "Mouser";
    api.getBom.mockImplementation(async () => bom([line([{ ...ref("C2", "c2"), differs: { supplier: "Mouser" } } as never, ref("C77", "c77")])]));
    await render(view(1));
    expect(labelled("Supplier").value).toBe("Mouser");
    await type(labelled("Manufacturer"), "Yageo");
    await wait(700);
    expect(own).toEqual({ c77: {}, c2: { supplier: "Mouser", manufacturer: "Yageo" } });
  });

  it("drops text that was no edit when the field changes elsewhere", async () => {
    const { own, reload } = backend({ r1: "R1" });
    own.r1!.manufacturer = "TI";
    await render(view(1));
    await type(labelled("Manufacturer"), "TI ");
    await wait(700);
    await reload(() => (own.r1!.manufacturer = "Onsemi"));
    await wait(2000);
    expect(labelled("Manufacturer").value).toBe("Onsemi");
    expect(api.updateBomOverride).not.toHaveBeenCalled();
  });

  it("keeps a space typed at the end while the text is saved", async () => {
    backend({ r1: "R1" });
    await render(view(1));
    await type(labelled("Manufacturer"), "Texas ");
    await wait(700);
    expect(labelled("Manufacturer").value).toBe("Texas ");
    expect(api.updateBomOverride.mock.calls[0]![2].manufacturer).toBe("Texas");
  });

  it("saves text typed just before another line is selected or the view closes", async () => {
    const { own } = backend({ c1: "C1", r1: "R1" }, [["c1"], ["r1"]]);
    await render(view(1));
    await type(labelled("Supplier"), "ForC1");
    await click("R1");
    expect(labelled("Supplier").value).toBe("");
    await wait(700);
    await type(labelled("Supplier"), "ForR1");
    await render(<p />);
    await wait(0);
    expect(own).toEqual({ c1: { supplier: "ForC1" }, r1: { supplier: "ForR1" } });
  });

  it("names a part whose save failed after another line was selected, and keeps its text", async () => {
    backend({ c1: "C1", r1: "R1" }, [["c1"], ["r1"]]);
    api.updateBomOverride.mockRejectedValue(new Error("refused"));
    await render(view(1));
    await type(labelled("Supplier"), "S");
    await click("R1");
    await wait(700);
    expect(host.textContent).toContain("Not saved: C1");
    await click("C1");
    expect(labelled("Supplier").value).toBe("S");
    expect(host.textContent).toContain("Autosave failed");
  });

  it("types a decimal price, and does not save one that is no number", async () => {
    const { own } = backend({ r1: "R1" });
    await render(view(1));
    for (const text of ["1", "1.", "1.2"]) await type(labelled("Unit price"), text);
    expect(labelled("Unit price").value).toBe("1.2");
    await wait(700);
    expect(own.r1).toEqual({ unitPrice: 1.2, currency: "USD" });
    await type(labelled("Unit price"), "2,5");
    await wait(2000);
    expect(labelled("Unit price").value).toBe("2,5");
    expect(own.r1!.unitPrice).toBe(1.2);
    expect(host.textContent).toContain("Unit price must be a number");
  });

  it("marks every part of a checked line, after the unsaved fields", async () => {
    const { own } = backend({ r1: "R1", r2: "R2" });
    await render(view(1));
    await type(labelled("Supplier"), "S");
    await act(async () => field('input[aria-label="Select R1,R2"]').click());
    await click("Mark DNP");
    await wait(700);
    expect(own).toEqual({ r1: { supplier: "S", dnp: true }, r2: { dnp: true } });
  });

  it.each([["stored", 1], ["refused", 0]])("keeps a field being saved when an older read arrives first and the save is %s", async (_name, stored) => {
    const { own } = backend({ r1: "R1" });
    await render(view(1));
    const early = pending<object>();
    const save = pending<void>();
    api.getBom.mockReturnValueOnce(early.promise);
    await type(labelled("Supplier"), "Mouser");
    await render(view(2));
    const write = api.updateBomOverride.getMockImplementation()!;
    api.updateBomOverride.mockImplementationOnce(async (...args: unknown[]) => { await save.promise; return write(...args); });
    await wait(700);
    await act(async () => early.resolve(bom([line([ref("R1", "r1")])])));
    expect(labelled("Supplier").value).toBe("Mouser");
    await act(async () => (stored ? save.resolve() : save.reject(new Error("refused"))));
    expect(labelled("Supplier").value).toBe("Mouser");
    expect(own.r1).toEqual(stored ? { supplier: "Mouser" } : {});
    expect(host.textContent).toContain(stored ? "Saved" : "Autosave failed");
  });

  it("does not take the default currency, typed back, for an edit", async () => {
    const { own, reload } = backend({ r1: "R1" });
    await render(view(1));
    await type(labelled("Currency"), "USDX");
    await type(labelled("Currency"), "USD");
    await reload(() => (own.r1!.currency = "EUR"));
    await wait(2000);
    expect(labelled("Currency").value).toBe("EUR");
    expect(api.updateBomOverride).not.toHaveBeenCalled();
  });

  it("keeps parts checked when their line changes, and marks no part that was not checked", async () => {
    const { own, reload } = backend({ r1: "R1", r2: "R2", r3: "R3" }, [["r1", "r2", "r3"]]);
    api.getBom.mockResolvedValueOnce(bom([line([ref("R1", "r1"), ref("R2", "r2")])]));
    await render(view(1));
    await act(async () => field('input[aria-label="Select R1,R2"]').click());
    await reload(() => {});
    expect(host.textContent).toContain("2 parts selected");
    await click("Mark DNP");
    await wait(0);
    expect(own).toEqual({ r1: { dnp: true }, r2: { dnp: true }, r3: {} });
  });

  it("marks the other checked parts when one is refused, and still says so after a reload", async () => {
    const { own, reload } = backend({ r1: "R1", r2: "R2" });
    await render(view(1));
    await act(async () => field('input[aria-label="Select R1,R2"]').click());
    api.updateBomOverride.mockRejectedValueOnce(new Error("gone"));
    await click("Mark DNP");
    await reload(() => {});
    expect(own).toEqual({ r1: {}, r2: { dnp: true } });
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Could not mark DNP on R1.");
  });

  it("stays on a board-only part when its own save moves it to another line", async () => {
    const onBoard = (refdes: string) => ({ ...ref(refdes, ""), partId: null }) as never;
    api.getBom.mockResolvedValue(bom([line([ref("A1", "a1")]), line([onBoard("R1"), onBoard("R2")])]));
    await render(view(1));
    await click("R1,R2");
    const answer = bom([line([ref("A1", "a1")]), line([onBoard("R1")], { manufacturerPartNumber: "ABC" }), line([onBoard("R2")])]);
    api.updateBomOverride.mockResolvedValue({ override: {}, bom: answer });
    await type(labelled("MPN"), "ABC");
    await wait(700);
    expect(labelled("MPN").value).toBe("ABC");
  });
});
