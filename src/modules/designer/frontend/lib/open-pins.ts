import type {
  DesignerPin,
  DesignerSchematicProjection,
} from "../../../../sdks";
import type { DesignerWorkspaceActions } from "../hooks/useDesignerWorkspace";
import { dispatchFailureMessage } from "../pcb/dispatch-failure";

/** Library types that need no wire: nothing is behind the pin. */
const NEEDS_NO_WIRE = new Set(["free", "no_connect"]);

/** The pins of a part that lead nowhere and are not marked as such yet. */
export function openPinsOf(
  partId: string,
  projection: DesignerSchematicProjection,
): DesignerPin[] {
  const part = projection.parts.find((each) => each.id === partId);
  if (!part) return [];
  // Pins of one name on one spot are drawn as one pin and do not connect each
  // other.
  const spots = new Map(
    part.pins.map(({ id, name, worldPositionNm: { x, y } }) => [
      id,
      `${x}:${y}:${name}`,
    ]),
  );
  // An isolated pin has a net of its own, with nothing else on it.
  const connected = new Set(
    projection.nets
      .filter(
        (net) =>
          new Set(net.pinIds.map((id) => spots.get(id) ?? id)).size > 1 ||
          net.wireIds.length > 0 ||
          net.labelIds.length > 0 ||
          net.primitiveIds.length > 0,
      )
      .flatMap((net) => net.pinIds),
  );
  return part.pins.filter(
    (pin) =>
      !connected.has(pin.id) &&
      !NEEDS_NO_WIRE.has(pin.electricalType) &&
      pin.electricalIntent == null,
  );
}

/** A chip without its supply does not work, so an open power input is never
 *  offered as "unused" in passing. */
export const mayStayOpen = (pin: DesignerPin): boolean =>
  pin.electricalType !== "power_in";

/** Mark pins as unused on purpose. Reports a failure itself; true when done. */
export async function markNoConnect(
  actions: Pick<DesignerWorkspaceActions, "dispatchCommand" | "setError">,
  pinIds: readonly string[],
): Promise<boolean> {
  const commands = pinIds.map((pinId) => ({
    type: "set_pin_electrical_intent" as const,
    pinId,
    intent: "no_connect" as const,
  }));
  try {
    const result = await actions.dispatchCommand(
      commands.length === 1
        ? commands[0]!
        : { type: "batch_commands", commands },
    );
    if (result.ok) return true;
    actions.setError(dispatchFailureMessage("Mark no-connect", result));
  } catch (error) {
    actions.setError(
      error instanceof Error ? error.message : "Marking no-connect failed",
    );
  }
  return false;
}
