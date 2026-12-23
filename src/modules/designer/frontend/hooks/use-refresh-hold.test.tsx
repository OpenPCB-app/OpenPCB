// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useContextMenuStore } from "../../../../shared/frontend/context-menu";
import { usePointerRelease } from "./use-pointer-release";
import { useRefreshHold } from "./use-refresh-hold";

const probes = new Set<() => boolean>();
const register = (probe: () => boolean) => {
  probes.add(probe);
  return () => void probes.delete(probe);
};
const held = () => [...probes].some((probe) => probe());
const finish = vi.fn();
const cancel = vi.fn();
let root: Root;

function Editor({ drawing }: { drawing: boolean }) {
  useRefreshHold(register, "canvas", () => drawing);
  usePointerRelease(drawing, finish, cancel);
  return null;
}
const render = (drawing: boolean) =>
  act(async () => root.render(<Editor drawing={drawing} />));
const pointer = (type: string, buttons = 0) =>
  window.dispatchEvent(new PointerEvent(type, { buttons }));

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  probes.clear();
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  useContextMenuStore.setState({ open: false, ownerId: null });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("holds exactly while the editor's own state says so", async () => {
  await render(false);
  expect(held()).toBe(false);
  await render(true);
  expect(held()).toBe(true);
  await render(false);
  expect(held()).toBe(false);
  await render(true);
  await act(async () => root.unmount());
  expect(held()).toBe(false);
  expect(probes.size).toBe(0);
});

it("holds while the editor's own context menu is open", async () => {
  await render(false);
  useContextMenuStore.setState({ open: true, ownerId: "canvas" });
  expect(held()).toBe(true);
  useContextMenuStore.setState({ open: true, ownerId: "sidebar" });
  expect(held()).toBe(false);
  useContextMenuStore.setState({ open: false, ownerId: "canvas" });
  expect(held()).toBe(false);
});

it("finishes a session released outside the canvas, once", async () => {
  await render(true);
  pointer("pointermove", 1);
  vi.runAllTimers();
  expect(finish).not.toHaveBeenCalled();
  pointer("pointerup");
  pointer("pointermove");
  vi.runAllTimers();
  expect(finish).toHaveBeenCalledTimes(1);
});

it("finishes a session whose release was never delivered", async () => {
  await render(true);
  pointer("pointermove", 0);
  vi.runAllTimers();
  expect(finish).toHaveBeenCalledTimes(1);
});

it("does not finish a session the canvas ended itself", async () => {
  await render(true);
  pointer("pointerup");
  await render(false);
  vi.runAllTimers();
  expect(finish).not.toHaveBeenCalled();
});

it("cancels a session the system took over", async () => {
  await render(true);
  pointer("pointercancel");
  vi.runAllTimers();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(finish).not.toHaveBeenCalled();
});
