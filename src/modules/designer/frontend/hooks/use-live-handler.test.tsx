// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InteractionHandler } from "../../../../shared/frontend/canvas/interaction";
import { useLiveHandler } from "./use-live-handler";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

it("a canvas that still holds the first handler reaches the newest one", async () => {
  let live!: InteractionHandler;
  function Probe({ handler }: { handler: InteractionHandler }) {
    live = useLiveHandler(handler);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const [first, second] = [vi.fn(), vi.fn()];
  await act(async () => root.render(<Probe handler={{ onPointerDown: first }} />));
  const held = live;
  await act(async () => root.render(<Probe handler={{ onPointerDown: second }} />));
  held.onPointerDown?.({} as never);
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledTimes(1);
  expect(live).toBe(held);
  await act(async () => root.unmount());
});
