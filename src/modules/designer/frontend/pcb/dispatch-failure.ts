import type { DesignerDispatchResult } from "../../../../sdks";

type DispatchFailure = DesignerDispatchResult & { ok: false };

/** What is wrong and what to do; null when there is only the code to show. */
function refusalReason(result: DispatchFailure): string | null {
  if ("detail" in result) return result.detail;
  switch (result.code) {
    case "DUPLICATE_REFERENCE":
      return `the name ${result.reference} is already in use. Choose another name.`;
    case "FOOTPRINT_PIN_MISMATCH":
      return `the footprint has no pad for these connected pins: ${result.missingPinNumbers.join(", ")}. Choose another footprint.`;
    case "FOOTPRINT_NOT_AVAILABLE":
      return "this component does not have that footprint. Choose another footprint.";
    case "COMPONENT_NOT_WIREABLE":
      return "this component has no pins. Choose another component.";
    case "COMPONENT_NOT_FOUND":
      return "this component is not in the library. Choose another component.";
    case "PCB_ZONE_BOARD_EXISTS":
      return `${result.layer} already has a zone for the whole board. Change that zone.`;
    default:
      return result.code.endsWith("_NOT_FOUND")
        ? "the item is no longer in the design."
        : null;
  }
}

/**
 * Human-readable message for a failed command dispatch. Keeps the backend's
 * problem detail instead of a generic "<op> failed" so route-tool rejections
 * tell the user what to fix.
 */
export function dispatchFailureMessage(
  op: string,
  result: DispatchFailure,
): string {
  if (result.code === "PCB_COPPER_ILLEGAL" && result.violations.length > 0) {
    const more = result.refusedCount - 1;
    return `${op} not changed: ${result.violations[0]!.message}${more > 0 ? ` (and ${more} more)` : ""}`;
  }
  const reason = refusalReason(result);
  return `${op} rejected${reason ? `: ${reason}` : ` (${result.code})`}`;
}
