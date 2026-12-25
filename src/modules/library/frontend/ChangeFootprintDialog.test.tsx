// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { ChangeFootprintDialog } from "./ChangeFootprintDialog";

const variant = (footprintId: string, isDefault: boolean) => ({
  footprintId, variantLabel: footprintId, isDefault, sortOrder: 0, mountType: "smd", padCount: 2,
});
vi.mock("./hooks/useComponentDetail", () => ({
  useComponentDetail: () => ({
    loading: false,
    error: null,
    detail: {
      component: { name: "Cap", isBuiltin: false },
      footprint: { id: "fp-0603", preview: null },
      footprintVariants: [variant("fp-0603", true), variant("fp-0402", false)],
    },
  }),
}));
vi.mock("./hooks/useFootprintGeometry", () => ({
  useFootprintGeometry: () => ({ status: "ready", model: { pads: [{ number: "1" }, { number: "2" }] } }),
}));
vi.mock("../../../shared/frontend/canvas/preview", () => ({ FootprintPreviewCanvas: () => null }));
vi.mock("./footprint-generator/FootprintGeneratorPanel", () => ({ FootprintGeneratorPanel: () => null, PinCoverage: () => null }));

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

// The designer needs the id: a part with a footprint of its own does not follow the default.
test("hands over the footprint that was chosen", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetched = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: {} })));
  vi.stubGlobal("fetch", fetched);
  const onDone = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(
    <ChangeFootprintDialog backendURL="http://test" componentId="cap" symbolPinNumbers={["1", "2"]} onDone={onDone} onCancel={() => undefined} />,
  ));
  const click = (text: string) => act(async () => {
    [...document.querySelectorAll("button")].find((button) => button.textContent?.includes(text))!.click();
  });
  await click("fp-0402");
  await click("Use selected footprint");
  expect(fetched).toHaveBeenCalledWith("http://test/api/modules/library/components/cap", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ defaultFootprintId: "fp-0402" }) }));
  expect(onDone).toHaveBeenCalledWith("fp-0402");
  await act(async () => root.unmount());
});
