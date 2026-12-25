import { useEffect, useRef } from "react";
import type { PcbPlacedPart } from "../../../../sdks";

interface SharedPartSelectionOptions {
  /** Undefined until the board is loaded. */
  placements: readonly PcbPlacedPart[] | undefined;
  selectedPlacementIds: ReadonlySet<string>;
  selectPlacements(placementIds: Set<string>): void;
  /** The schematic parts that are selected, in whichever editor that was done. */
  selectedPartIds: ReadonlySet<string>;
  onSelectedPartsChange(partIds: Set<string>): void;
}

/**
 * One selection for the schematic and the board: the parts that were selected when the
 * board editor opened are selected here once the board is loaded, and every change here
 * is what the schematic shows when the user goes back.
 */
export function useSharedPartSelection(options: SharedPartSelectionOptions): void {
  const latest = useRef(options);
  latest.current = options;
  const { placements, selectedPlacementIds } = options;
  const initialIds = useRef(selectedPlacementIds);
  const adopted = useRef(false);

  useEffect(() => {
    if (!placements) return;
    const { selectedPartIds, selectPlacements, onSelectedPartsChange } =
      latest.current;
    const untouched = selectedPlacementIds === initialIds.current;
    if (untouched) {
      if (adopted.current) return;
      adopted.current = true;
      const ids = placements
        .filter((placement) => selectedPartIds.has(placement.partId))
        .map((placement) => placement.id);
      if (ids.length > 0) selectPlacements(new Set(ids));
      return;
    }
    const partIds = new Set(
      placements
        .filter((placement) => selectedPlacementIds.has(placement.id))
        .map((placement) => placement.partId),
    );
    const same =
      partIds.size === selectedPartIds.size &&
      [...partIds].every((id) => selectedPartIds.has(id));
    if (!same) onSelectedPartsChange(partIds);
  }, [placements, selectedPlacementIds]);
}
