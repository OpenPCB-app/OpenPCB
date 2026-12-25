import type { DesignerBatchableCommand } from "../../sdks/designer/types";

/** A trace or via as the net change sees it. */
interface NettedItem {
  id: string;
  netId: string | null;
}

/**
 * The commands that put every one of `items` on `netId`; null takes the net
 * away. They belong in one batch: it judges them together, so copper that
 * touches is no short on the way.
 */
export function changeNet(
  items: { traces: readonly NettedItem[]; vias: readonly NettedItem[] },
  netId: string | null,
): DesignerBatchableCommand[] {
  const moves = (item: NettedItem): boolean => item.netId !== netId;
  return [
    ...items.traces.filter(moves).map(
      ({ id }): DesignerBatchableCommand => ({
        type: "pcb_update_trace",
        traceId: id,
        netId,
      }),
    ),
    ...items.vias.filter(moves).map(
      ({ id }): DesignerBatchableCommand => ({
        type: "pcb_update_via",
        viaId: id,
        netId,
      }),
    ),
  ];
}
