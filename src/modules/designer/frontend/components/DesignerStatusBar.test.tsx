// @vitest-environment happy-dom
import React, { act, createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DesignerStatusBar } from "./DesignerStatusBar";

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => vi.unstubAllGlobals());

const render = (props: Partial<ComponentProps<typeof DesignerStatusBar>>) =>
  renderToStaticMarkup(
    createElement(DesignerStatusBar, {
      selection: "None",
      drcCount: null,
      onDrcClick: () => undefined,
      ...props,
    }),
  );

test("the check segment takes the colour of the worst finding", () => {
  expect(render({ drcCount: 3, drcSeverity: "warning" })).toContain("bg-drc-warning");
  expect(render({ drcCount: 3, drcSeverity: "warning" })).not.toContain("bg-drc-error");
  expect(render({ drcCount: 3, drcSeverity: "error" })).toContain("bg-drc-error");
  expect(render({ drcCount: 0, drcSeverity: "warning" })).toContain("bg-drc-info");
});

test("a check that never ran says so and still opens its panel", async () => {
  const open = vi.fn();
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () =>
    root.render(<DesignerStatusBar selection="None" drcCount={null} drcLabel="ERC" onDrcClick={open} />),
  );
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="ERC not run"]')!;
  expect(button.textContent).toBe("ERC not run");
  button.click();
  expect(open).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});

test("a running check says so instead of the old count", () => {
  const html = render({ drcCount: 3, drcRunning: true });
  expect(html).toContain("DRC running…");
  expect(html).not.toContain(">3<");
});
