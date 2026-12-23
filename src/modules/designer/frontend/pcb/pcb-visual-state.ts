import type { PcbCopperLayerId, PcbDisplayMode } from "../../../../sdks";
import { isCopperLayerId } from "../../../../sdks";

export interface PcbVisualState {
  mode: PcbDisplayMode;
  /** Never dimmed, whatever net its copper is on. */
  activeLayer: PcbCopperLayerId;
  /** Net being routed; its airwires stay bright. */
  activeNetId: string | null;
  routing: boolean;
  /** Opacity of copper that is not on the active layer. 1 = not dimmed. */
  inactiveLayerOpacity: number;
  boardTintOpacity: number;
  ratsnestOpacity: number;
  ratsnestDimOpacity: number;
}

/** Copper of the other nets while one net is highlighted. */
export const OTHER_NET_OPACITY = 0.3;
/** "Dim": clearly in the background, still readable as copper. */
const DIM_OPACITY = 0.35;
/** While routing in "Normal", the other layers step back a little. */
const ROUTING_OPACITY = 0.6;

export function createPcbVisualState({
  displayMode,
  activeLayer,
  routeNetId = null,
  routing = false,
}: {
  displayMode: PcbDisplayMode;
  activeLayer: PcbCopperLayerId;
  routeNetId?: string | null;
  routing?: boolean;
}): PcbVisualState {
  return {
    mode: displayMode,
    activeLayer,
    activeNetId: routeNetId,
    routing,
    inactiveLayerOpacity:
      displayMode !== "normal" ? DIM_OPACITY : routing ? ROUTING_OPACITY : 1,
    boardTintOpacity: displayMode === "solo" ? 0.018 : 0,
    ratsnestOpacity: routing ? 0.55 : 0.42,
    ratsnestDimOpacity: routing ? 0.12 : 0.16,
  };
}

/** False only for the inactive layers in "Hide". */
export function shouldRenderCopperLayer(
  visualState: PcbVisualState,
  layer: PcbCopperLayerId,
): boolean {
  return visualState.mode !== "solo" || layer === visualState.activeLayer;
}

export function layerOpacity(
  visualState: PcbVisualState,
  layer: PcbCopperLayerId,
): number {
  return layer === visualState.activeLayer
    ? 1
    : visualState.inactiveLayerOpacity;
}

/**
 * Opacity of a via from the copper layers it spans. A through via has copper on
 * every layer, so it is always an obstacle and never dimmed.
 */
export function viaOpacity(
  visualState: PcbVisualState,
  span: readonly PcbCopperLayerId[],
): number {
  return Math.max(
    0,
    ...span
      .filter((layer) => shouldRenderCopperLayer(visualState, layer))
      .map((layer) => layerOpacity(visualState, layer)),
  );
}

/**
 * Opacity of any board layer of a part. Silkscreen, mask, paste and the like
 * go with the outer copper layer of their side; "Hide" leaves them faint so the
 * parts on the other side can still be placed.
 */
export function boardLayerOpacity(
  visualState: PcbVisualState,
  layer: string,
): number {
  if (isCopperLayerId(layer))
    return shouldRenderCopperLayer(visualState, layer)
      ? layerOpacity(visualState, layer)
      : 0;
  if (layer.startsWith("F.")) return layerOpacity(visualState, "F.Cu");
  if (layer.startsWith("B.")) return layerOpacity(visualState, "B.Cu");
  return 1;
}
