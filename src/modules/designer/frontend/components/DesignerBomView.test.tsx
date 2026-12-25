// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BomLine } from "../../../../sdks";
import { bomFieldsOf } from "../hooks/use-bom-drafts";
import { DesignerBomView } from "./DesignerBomView";

const api = vi.hoisted(() => ({ getBom: vi.fn(), updateBomOverride: vi.fn() }));
vi.mock("../api", () => ({ createDesignerApi: () => api }));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const line = (differs: BomLine["refs"][number]["differs"][], patch: Partial<BomLine>) =>
  ({
    id: "line",
    refs: differs.map((own, index) => ({
      refdes: `R${index + 1}`, partId: `r${index + 1}`, placementId: null, pcbLayer: null, dnp: false,
      ...(own && { differs: own }),
    })),
    refdesList: differs.map((_, index) => `R${index + 1}`).join(","),
    value: "10k", footprint: "0603", description: null, quantity: differs.length,
    manufacturer: null, manufacturerPartNumber: null, lcscPartNumber: null, supplier: null,
    unitPrice: null, currency: null, dnp: false, assemblySide: null, notes: null, warnings: [],
    ...patch,
  }) as BomLine;

async function show(row: BomLine): Promise<void> {
  api.getBom.mockResolvedValue({ designId: "d", revision: 1, rows: [row], summary: { currency: "USD" }, warnings: [] });
  await act(async () =>
    root.render(<DesignerBomView moduleId="designer" designId="d" revision={1} onShowSchematic={vi.fn()} onShowPcb={vi.fn()} />),
  );
}

it("adds up each part's own price in the line and in the total", async () => {
  await show(line([undefined, { unitPrice: 0.5 }], { unitPrice: 0.01, currency: "USD" }));
  expect(host.textContent?.match(/\$0\.51/g)).toHaveLength(2);
});

it("shows a part's own side when its line has parts on both sides", async () => {
  const mixed = line([{ assemblySide: "bottom" }, { assemblySide: "top" }], { assemblySide: "mixed" });
  expect(mixed.refs.map((ref) => bomFieldsOf(mixed, ref).assemblySide)).toEqual(["bottom", "top"]);
  await show(mixed);
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="Assembly side"]')!.value).toBe("bottom");
});

it("a line with a part number is not listed as missing one because of another warning", async () => {
  const text = "R1, r1: 2 parts have the same reference";
  await show(line([undefined], { manufacturerPartNumber: "NE555P", warnings: [text] }));
  expect(host.textContent).toContain(text);
  expect(host.querySelector('[title="Exact"]')).not.toBeNull();
  expect(host.querySelector('[title="Suggested"]')).toBeNull();
});
