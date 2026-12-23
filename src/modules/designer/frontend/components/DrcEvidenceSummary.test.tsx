import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { DrcRunEvidence, PcbNetClass } from "../../../../sdks";
import { DrcEvidenceSummary, DrcLimitations } from "./DrcEvidenceSummary";

test("older reports have unknown execution evidence and no coverage claim", () => {
  const html = renderToStaticMarkup(createElement(DrcEvidenceSummary, { evidence: undefined }));
  expect(html).toContain("Execution evidence unavailable");
  expect(html).toContain("does not establish full geometry or standards coverage");
  expect(html).not.toContain("stages ran");
  expect(html).not.toContain("status-success");
});

test("execution, requested suppression options, and unsuppressed limitations stay visible", () => {
  const evidence: DrcRunEvidence = {
    version: 1, scope: "batch", executedStages: ["rules", "outline"],
    ignoredRuleClasses: ["manufacturability"],
    ignoredRuleCodes: ["COPPER_SHAPE_UNCHECKED"],
    severityOverrides: { COPPER_SHAPE_UNCHECKED: "ignore", TRACE_WIDTH_MIN: "warning" },
    waivedIds: ["a", "b"],
    limitations: [{ code: "COPPER_SHAPE_UNCHECKED", message: "Geometry budget exceeded", anchors: [] }],
  };
  const limitations = renderToStaticMarkup(createElement(DrcLimitations, { evidence }));
  // What was not checked is in plain view; how the run was made is one click away.
  expect(limitations).toContain("Geometry budget exceeded");
  expect(limitations).not.toContain("<details");
  const html = renderToStaticMarkup(createElement(DrcEvidenceSummary, { evidence }));
  const [visible, details] = html.split("<details") as [string, string];
  expect(visible).toContain("does not certify board manufacturability or electrical correctness");
  expect(details).toContain("2 rules turned off</summary>");
  expect(html).toContain("2 stages ran");
  expect(html).toContain("Requested ignored classes: 1");
  expect(html).toContain("Ignored codes: 1");
  expect(html).toContain("Requested waiver IDs: 2");
  expect(html).toContain("TRACE_WIDTH_MIN: warning");
  expect(html).not.toContain("status-success");
});

test("an empty limitations list never establishes full coverage", () => {
  const evidence: DrcRunEvidence = {
    version: 1, scope: "batch", executedStages: ["rules"], ignoredRuleClasses: [],
    ignoredRuleCodes: [], severityOverrides: {}, waivedIds: [], limitations: [],
  };
  const html = renderToStaticMarkup(createElement(Fragment, null,
    createElement(DrcLimitations, { evidence }), createElement(DrcEvidenceSummary, { evidence })));
  expect(html).toContain("does not establish full geometry or standards coverage");
  expect(html).not.toContain("No limitations");
});

test.each([
  [[{}, {}], "Not checked: trace width for current and spacing for voltage."],
  [[{}, { voltageV: 24 }], "Not checked: trace width for current. No net class has a current."],
  [[{ currentA: 2 }, {}], "Not checked: spacing for voltage. No net class has a voltage."],
  [[{ currentA: 2 }, { voltageMinV: -325, voltageMaxV: 325 }], null],
])("classes %j", (netClasses, message) => {
  const html = renderToStaticMarkup(createElement(DrcLimitations, {
    evidence: undefined, netClasses: netClasses as PcbNetClass[],
  }));
  if (message) expect(html).toContain(message);
  else expect(html).not.toContain("Not checked");
});
