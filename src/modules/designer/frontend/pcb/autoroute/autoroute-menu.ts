import type { DesignerPcbProjection } from "../../../../../sdks";
import type { ContextMenuGroup } from "../../../../../shared/frontend/context-menu";
import type { PcbSelection } from "../pcb-selection";
import { netsOfSelection } from "./autoroute-scope";

/**
 * "Route this net" for the net under the cursor, and "Route these nets" for the
 * selection. Null when neither is on a net.
 */
export function autorouteMenuGroup({
  projection,
  clickedNetId,
  selection,
  pinnedNetId,
  isRunning,
  onRoute,
}: {
  projection: DesignerPcbProjection;
  clickedNetId: string | null;
  selection: PcbSelection;
  pinnedNetId: string | null;
  isRunning: boolean;
  onRoute: (netIds: ReadonlySet<string>) => void;
}): ContextMenuGroup | null {
  const open = new Set(projection.ratsnest.map(({ netId }) => netId));
  const items = new Map<string, ContextMenuGroup["items"][number]>();
  const offer = (netIds: ReadonlySet<string>): void => {
    const openIds = [...netIds].filter((id) => open.has(id)).sort();
    const [only, second] = openIds.length > 0 ? openIds : netIds;
    if (!only) return;
    const isOne = second === undefined;
    const id = isOne ? `route-net-${only}` : "route-nets";
    items.set(id, {
      kind: "action",
      id,
      label: isOne
        ? `Route this net (${projection.netNames[only] ?? only})`
        : `Route these nets (${openIds.length || netIds.size})`,
      disabled: isRunning || openIds.length === 0,
      onSelect: () => onRoute(new Set(openIds)),
    });
  };
  if (clickedNetId) offer(new Set([clickedNetId]));
  const selected = netsOfSelection(projection, selection);
  offer(selected);
  if (items.size === 0 && pinnedNetId) offer(new Set([pinnedNetId]));
  return items.size > 0
    ? { id: "autoroute", items: [...items.values()] }
    : null;
}
