import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { DesignerStatusBar } from "./DesignerStatusBar";

const render = (drcCount: number, drcSeverity: "error" | "warning"): string =>
  renderToStaticMarkup(
    createElement(DesignerStatusBar, {
      selection: "None",
      drcCount,
      drcSeverity,
    }),
  );

test("the check segment takes the colour of the worst finding", () => {
  expect(render(3, "warning")).toContain("bg-drc-warning");
  expect(render(3, "warning")).not.toContain("bg-drc-error");
  expect(render(3, "error")).toContain("bg-drc-error");
  expect(render(0, "warning")).toContain("bg-drc-info");
});
