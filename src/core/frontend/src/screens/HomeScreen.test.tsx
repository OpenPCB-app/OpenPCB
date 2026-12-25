// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useDialogHostStore } from "@shared/frontend/ui/dialog-host-store";
import { HomeScreen } from "./HomeScreen";
import { copyName } from "./home/format";

vi.mock("./home/HomeSidebar", () => ({ HomeSidebar: () => null }));
vi.mock("../providers/BootstrapProvider", () => {
  const bootstrap = {
    backendURL: "http://app",
    moduleRegistry: { modules: [{ id: "designer", status: "loaded" }] },
  };
  return { useBootstrap: () => bootstrap };
});

const at = "2026-01-01T00:00:00.000Z";
const design = (id: string, name: string) => ({ id, name, revision: 0, createdAt: at, updatedAt: at });
let designs = [design("d1", "Board")];
let refusal: { status: number; detail: string } | null;
let sent: Array<{ method: string; path: string; body: unknown }>;
let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  designs = [design("d1", "Board")];
  refusal = null;
  sent = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (!init?.method) return Response.json({ data: { designs } });
    const body = JSON.parse(String(init.body)) as { name: string };
    sent.push({ method: init.method, path: url.replace("http://app/api/modules/designer", ""), body });
    if (refusal) return Response.json(refusal, { status: refusal.status });
    if (init.method === "PATCH") designs = [design("d1", body.name)];
    else designs = [...designs, design("d2", body.name)];
    return Response.json({ data: { design: designs.at(-1) } });
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<HomeScreen />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function choose(label: string): Promise<void> {
  const trigger = host.querySelector<HTMLButtonElement>('[aria-label="More actions"]')!;
  await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent!.trim() === label)!;
  await act(async () => item.click());
}

test("Duplicate makes a copy with a free name and selects it", async () => {
  designs = [design("d1", "Board"), design("d3", "Board copy")];
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(<HomeScreen />));
  await choose("Duplicate");
  expect(sent).toEqual([{ method: "POST", path: "/designs/d1/copy", body: { name: "Board copy 2" } }]);
  expect(host.querySelector("aside [title]")!.textContent).toBe("Board copy 2");
});

test("Rename asks for the name, sends it trimmed, and does nothing when it is cancelled or the same", async () => {
  for (const answer of [null, " Board "]) {
    await choose("Rename…");
    const request = useDialogHostStore.getState().queue[0]!;
    await act(async () => (request.settle as (value: string | null) => void)(answer));
  }
  expect(sent).toEqual([]);
  await choose("Rename…");
  const request = useDialogHostStore.getState().queue[0]!;
  await act(async () => (request.settle as (value: string | null) => void)(" Sensor "));
  expect(sent).toEqual([{ method: "PATCH", path: "/designs/d1", body: { name: "Sensor" } }]);
  expect(host.textContent).toContain("Sensor");
});

test("a refused copy says why", async () => {
  refusal = { status: 409, detail: "Some tracks of this design have no net. Repair them first, then copy the design." };
  await choose("Duplicate");
  expect(host.textContent).toContain("Some tracks of this design have no net.");
  expect(host.textContent).toContain("Board");
});

test("the name of a copy stays within the limit", () => {
  expect(copyName("x".repeat(120), [])).toHaveLength(120);
  expect(copyName("A", ["A copy", "A copy 2"])).toBe("A copy 3");
});
