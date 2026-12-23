/**
 * Pure decision logic for route-mode pointer clicks. Extracted from the
 * PcbCanvas onPointerDown route branch so the click semantics are unit-testable
 * and PcbCanvas only wires events (see route-tool-state.ts for the session
 * reducer this drives).
 */

/**
 * Minimal view of a resolved route anchor (PcbCanvas `resolveRouteAnchor`,
 * optionally enriched with a same-layer trace-interior hit) that the click
 * decision needs. A non-null `netId` with `onPad: false` means the anchor sits
 * on copper (trace endpoint/interior or via) of that net.
 */
export interface RouteClickAnchor {
  /** Cursor landed on a footprint pad. */
  onPad: boolean;
  /** Net of the snapped object (pad/trace/via), null for free space. */
  netId: string | null;
}

export type RouteClickAction =
  /** No active session — begin a new one at the anchor. */
  | "start"
  /** Extend the session with an intermediate waypoint. */
  | "waypoint"
  /** Commit the session path through the anchor and end the session. */
  | "finish"
  /** Propose an A*-completed path to the clicked pad (explicit-accept preview). */
  | "auto-finish";

/**
 * A route may finish on copper only when doing so cannot create a short: the
 * nets match, or one side has no net (the session then takes the net it lands
 * on, `adoptSessionNet`). A different-net click is treated as a waypoint — live
 * DRC flags the crossing instead of silently connecting two nets.
 */
function finishAllowed(
  sessionNetId: string | null,
  anchor: RouteClickAnchor,
): boolean {
  if (anchor.netId === null) return anchor.onPad;
  return sessionNetId === null || sessionNetId === anchor.netId;
}

/**
 * Decide what a route-mode click does.
 *
 * - idle → start a session at the anchor
 * - Ctrl/Cmd+click on a compatible-net pad while routing (with the
 *   auto-finish feature enabled) → propose an A* completion to that pad
 *   instead of finishing straight there
 * - click on a compatible-net pad → finish (classic pad-to-pad route)
 * - click on compatible-net copper (trace endpoint/interior, via) → finish in
 *   a T-junction
 * - double-click (clickCount ≥ 2) → finish anywhere, leaving a dangling end;
 *   the first click of the pair has already landed as a waypoint at the same
 *   point, which the reducer/preview dedupe collapse
 * - anything else → waypoint
 */
export function resolveRouteClickAction(input: {
  routing: boolean;
  anchor: RouteClickAnchor;
  sessionNetId: string | null;
  clickCount: number;
  /** Ctrl/Cmd held AND the pcb.routeAutoFinish flag is on. */
  autoFinishModifier?: boolean;
}): RouteClickAction {
  if (!input.routing) return "start";
  if (finishAllowed(input.sessionNetId, input.anchor)) {
    return input.anchor.onPad && input.autoFinishModifier
      ? "auto-finish"
      : "finish";
  }
  if (input.clickCount >= 2) return "finish";
  return "waypoint";
}
