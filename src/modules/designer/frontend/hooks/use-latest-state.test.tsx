// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLatestState } from "./use-latest-state";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

it("a release sees the press that React has not rendered yet", async () => {
  type Drag = { moved: boolean };
  let gesture!: ReturnType<typeof useLatestState<Drag | null>>;
  function Probe() {
    gesture = useLatestState<Drag | null>(null);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  await act(async () => {
    const [, set, latest] = gesture;
    set({ moved: false });
    set((previous) => previous && { ...previous, moved: true });
    expect(latest.current).toEqual({ moved: true });
  });
  expect(gesture[0]).toEqual({ moved: true });
  await act(async () => root.unmount());
});
