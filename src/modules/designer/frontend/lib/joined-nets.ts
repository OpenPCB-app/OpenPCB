import type { DesignerSchematicProjection } from "../../../../sdks";
import { formatShortcut } from "@shared/frontend/ui/shortcut";

type Nets = Pick<DesignerSchematicProjection, "nets">;

/**
 * One message for every net an edit made out of nets that already connected
 * something. Wiring up a free pin is the normal case and says nothing.
 */
export function joinedNetMessages(before: Nets, after: Nets): string[] {
  const earlierNetByPin = new Map(
    before.nets
      .filter((net) => net.pinIds.length > 1)
      .flatMap((net) => net.pinIds.map((pinId) => [pinId, net] as const)),
  );
  return after.nets.flatMap((net) => {
    const names = [
      ...new Set(net.pinIds.flatMap((id) => earlierNetByPin.get(id) ?? [])),
    ].map((earlier) => earlier.name);
    if (names.length < 2) return [];
    const list = `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    return [
      `Joined ${list}. The net is now ${net.name}. ${formatShortcut("Mod+Z")} undoes it.`,
    ];
  });
}
