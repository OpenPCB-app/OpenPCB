import { Layers } from "lucide-react";
import type { ReactElement } from "react";
import type {
  PcbCopperLayerId,
  PcbLayerCount,
  PcbViewSide,
} from "../../../../sdks";
import { copperLayersForCount } from "../../../../sdks";
import { PCB_LAYER_LABELS } from "../../../../shared/frontend/canvas/layers";
import { copperLayerColor } from "./pcb-layer-colors";
import { PcbSideModeButton } from "./PcbSideModeButton";

/** Inner layers past In2 have no label of their own and show their id. */
const LAYER_LABELS = PCB_LAYER_LABELS as Record<string, string | undefined>;

interface PcbLayerTabStripProps {
  activeLayer: PcbCopperLayerId;
  onSetActiveLayer: (layer: PcbCopperLayerId) => void;
  layerCount?: PcbLayerCount;
  /** Side-mode chip; hidden when the caller does not wire it. */
  viewSide?: PcbViewSide;
  onToggleViewSide?: () => void;
}

/**
 * 22px strip under the PCB canvas: the copper layers a tool can work on, and
 * which one is active. Every other layer is in the Layers panel.
 */
export function PcbLayerTabStrip({
  activeLayer,
  onSetActiveLayer,
  layerCount = 2,
  viewSide,
  onToggleViewSide,
}: PcbLayerTabStripProps): ReactElement {
  return (
    <div
      role="tablist"
      aria-label="PCB layers"
      data-canvas-controls
      className="flex h-[22px] shrink-0 items-stretch overflow-x-auto border-t border-border bg-surface-panel text-2xs"
      style={{ scrollbarWidth: "none" }}
    >
      <span className="flex shrink-0 items-center px-2">
        <Layers
          aria-hidden="true"
          className="h-[11px] w-[11px] text-text-tertiary"
        />
      </span>
      {copperLayersForCount(layerCount).map((layer) => {
        const active = layer === activeLayer;
        const label = LAYER_LABELS[layer] ?? layer;
        return (
          <button
            key={layer}
            type="button"
            role="tab"
            aria-selected={active}
            title={`Work on ${label} (${layer})`}
            data-testid={`pcb-layer-tab-${layer}`}
            onClick={() => onSetActiveLayer(layer)}
            className={`inline-flex shrink-0 items-center gap-1.5 border-r border-border px-2 whitespace-nowrap transition-colors outline-none ${
              active
                ? "bg-surface-control font-medium text-text-strong"
                : "text-text-secondary hover:bg-surface-hover hover:text-text-strong"
            }`}
          >
            <span
              aria-hidden="true"
              className="inline-block h-2 w-2 shrink-0 ring-1 ring-black/40"
              style={{ backgroundColor: copperLayerColor(layer) }}
            />
            {label}
          </button>
        );
      })}
      <span className="flex-1" />
      {viewSide && onToggleViewSide ? (
        <span className="flex shrink-0 items-center px-1.5">
          <PcbSideModeButton viewSide={viewSide} onToggle={onToggleViewSide} />
        </span>
      ) : null}
    </div>
  );
}
