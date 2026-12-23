import type {
  DesignerBatchableCommand,
  DesignerPcbProjection,
  PcbCopperLayerId,
} from "../../../../sdks";
import { DESIGNER_BATCH_MAX_COMMANDS } from "../../../../sdks/designer";
import type { PcbSelection } from "./pcb-selection";

export interface DeletePlan {
  /** The rows that go, as one batch: one user action is one undo step. */
  commands: DesignerBatchableCommand[];
  /** What stays and what to do about it, or null when everything goes. */
  notice: string | null;
}

/**
 * What Delete does with a selection. The backend refuses a batch as a whole,
 * so a row it would refuse must not be in it.
 */
export function planDelete(
  selection: Partial<PcbSelection>,
  projection: DesignerPcbProjection,
  isLayerShown: (layer: PcbCopperLayerId) => boolean,
): DeletePlan {
  const commands: DesignerBatchableCommand[] = [];
  let locked = 0;
  const picked = <Row extends { id: string; lockedAt?: string | null }>(
    ids: ReadonlySet<string> | undefined,
    rows: readonly Row[],
  ): Row[] =>
    rows.filter((row) => {
      if (!ids?.has(row.id)) return false;
      if (row.lockedAt) locked += 1;
      return !row.lockedAt;
    });

  for (const { id } of picked(selection.traceIds, projection.traces))
    commands.push({ type: "pcb_delete_trace", traceId: id });
  for (const { id } of picked(selection.viaIds, projection.vias))
    commands.push({ type: "pcb_delete_via", viaId: id });
  for (const { id } of picked(selection.freeHoleIds, projection.freeHoles))
    commands.push({ type: "pcb_delete_free_hole", freeHoleId: id });
  for (const { id } of picked(selection.freePadIds, projection.freePads))
    commands.push({ type: "pcb_delete_free_pad", freePadId: id });
  for (const { id } of picked(
    selection.overlayTextIds,
    projection.overlayTexts,
  ))
    commands.push({ type: "pcb_delete_overlay_text", overlayTextId: id });
  for (const zone of picked(selection.zoneIds, projection.zones)) {
    // A board-wide pour is switched in the Layers panel, never deleted here,
    // and what is not visible is never deleted (zone contract §12.3).
    if (zone.region.kind === "polygon" && isLayerShown(zone.layer))
      commands.push({ type: "pcb_delete_zone", zoneId: zone.id });
  }
  for (const keepout of picked(selection.keepoutIds, projection.keepouts)) {
    if (keepout.layers.some(isLayerShown))
      commands.push({ type: "pcb_delete_keepout", keepoutId: keepout.id });
  }

  // A footprint belongs to its schematic part: deleted here, it would only be
  // placed anew somewhere else.
  const parts = projection.placements
    .filter((placement) => selection.placementIds?.has(placement.id))
    .map((placement) => placement.reference);
  const notices: string[] = [];
  if (parts.length > 0) {
    const names = parts.length > 3 ? `the ${parts.length} parts` : parts.join(", ");
    notices.push(`Delete ${names} in the schematic`);
  }
  if (locked > 0) {
    notices.push(
      locked === 1
        ? "One item is locked. Unlock it to delete it"
        : `${locked} items are locked. Unlock them to delete them`,
    );
  }
  const steps = Math.ceil(commands.length / DESIGNER_BATCH_MAX_COMMANDS);
  if (steps > 1) notices.push(`Large delete: press Undo ${steps} times to restore it`);
  return {
    commands,
    notice: notices.length > 0 ? notices.join(" · ") : null,
  };
}
