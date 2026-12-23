import { describe, expect, test } from "bun:test";
import { dispatchFailureMessage } from "../../../modules/designer/frontend/pcb/dispatch-failure";

describe("dispatchFailureMessage", () => {
  test("keeps the backend problem detail when present", () => {
    expect(
      dispatchFailureMessage("Trace", {
        ok: false,
        code: "INVALID_PCB_TRACE",
        detail: "path must contain at least 2 distinct points",
      }),
    ).toBe("Trace rejected: path must contain at least 2 distinct points");
  });

  test("falls back to the error code when no detail exists", () => {
    expect(
      dispatchFailureMessage("Via", {
        ok: false,
        code: "REVISION_CONFLICT",
        conflict: { expected: 3, actual: 5 },
      }),
    ).toBe("Via rejected (REVISION_CONFLICT)");
  });

  test("a copper refusal names what is wrong instead of a rule code", () => {
    expect(
      dispatchFailureMessage("Trace", {
        ok: false,
        code: "PCB_COPPER_ILLEGAL",
        detail: "2 DRC violation(s): TRACE_WIDTH_MIN (0.05/0.2), …",
        violations: [
          { message: "Trace 0.050 mm is narrower than the 0.200 mm minimum" },
        ] as never,
        refusedCount: 2,
      }),
    ).toBe(
      "Trace not changed: Trace 0.050 mm is narrower than the 0.200 mm minimum (and 1 more)",
    );
  });
});
