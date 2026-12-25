import { describe, expect, test } from "vitest";
import { validationReportNotice, validationReportState } from "./validation-report-state";

describe("validation report freshness", () => {
  const current = {
    report: { designId: "a", revision: 7 },
    designId: "a",
    revision: 7,
    previous: false,
  };

  test("requires matching design and known current revision", () => {
    expect(validationReportState(current)).toBe("current");
    expect(validationReportState({ ...current, report: null })).toBe("missing");
    expect(validationReportState({ ...current, designId: "b" })).toBe("missing");
    expect(validationReportState({ ...current, revision: null })).toBe("unknown-revision");
    expect(validationReportState({ ...current, revision: 8 })).toBe("stale");
    // The check saw an edit on the board that did not redraw the schematic.
    expect(validationReportState({ ...current, revision: 6 })).toBe("current");
    expect(validationReportState({ ...current, previous: true })).toBe("previous");
  });

  test("a DRC report the backend calls out of date is stale and says why", () => {
    const report = { ...current.report, staleReason: "engine-changed" as const };
    expect(validationReportState({ ...current, report })).toBe("stale");
    expect(validationReportNotice("DRC", "stale", "engine-changed")).toBe(
      "Previous DRC report: the DRC checks changed with this version of OpenPCB. Re-run DRC.",
    );
    expect(validationReportNotice("DRC", "stale", "library-changed")).toContain(
      "a footprint in the library changed",
    );
    expect(validationReportNotice("ERC", "stale")).toContain("the design changed");
  });

  test("historical notices never describe the report as current", () => {
    for (const kind of ["ERC", "DRC"] as const) {
      for (const state of ["previous", "stale", "unknown-revision"] as const) {
        expect(validationReportNotice(kind, state)).toMatch(/previous/i);
      }
      expect(validationReportNotice(kind, "current")).toBeNull();
      expect(validationReportNotice(kind, "missing")).toBeNull();
    }
  });
});
