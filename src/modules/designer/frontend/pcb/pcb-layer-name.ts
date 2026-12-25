import { PCB_LAYER_LABELS } from "../../../../shared/frontend/canvas/layers";

const NAMES = PCB_LAYER_LABELS as Record<string, string | undefined>;

/** The one name a layer has on screen. Inner layers past In2 have none and show their id. */
export function layerName(id: string): string {
  return NAMES[id] ?? id;
}
