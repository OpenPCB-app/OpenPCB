import { useEffect, useRef, type ReactElement } from "react";
import {
  isEditableTarget,
  isInsideOverlay,
  isKeyEventConsumed,
  isModalOpen,
} from "@shared/frontend/keyboard/shortcut-guard";
import { useEscapeLayer } from "@shared/frontend/keyboard/use-escape-layer";
import type { DesignerPcbProjection } from "../../../../sdks";
import { layerName } from "./pcb-layer-name";
import type { PcbHitCandidate } from "./pcb-hit";

const POPUP_KEYS = new Set(["ArrowUp", "ArrowDown", "Enter"]);

/**
 * Floating disambiguation chooser shown after Alt+click on a stack of
 * overlapping primitives. Lists every candidate with a one-line label so
 * the user can click the exact item (or arrow-key + Enter, or repeat
 * Alt+click to cycle).
 *
 * Positioning is fixed in screen space at the click location. Closing is
 * any of: pick, Escape, a press outside it (except Alt+click on the canvas).
 */
interface PopupItem {
  candidate: PcbHitCandidate;
  label: string;
}

export function PcbDisambiguationPopup({
  items,
  activeIndex,
  screenX,
  screenY,
  onPick,
  onClose,
  onCycle,
}: {
  items: ReadonlyArray<PopupItem>;
  activeIndex: number;
  screenX: number;
  screenY: number;
  onPick: (index: number) => void;
  onClose: () => void;
  onCycle: (direction: 1 | -1) => void;
}): ReactElement | null {
  const ref = useRef<HTMLDivElement | null>(null);

  useEscapeLayer(onClose);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent): void => {
      if (!POPUP_KEYS.has(event.key)) return;
      // Holding an arrow may cycle; a held Enter must not pick repeatedly.
      if (isKeyEventConsumed(event, { allowRepeat: event.key !== "Enter" }))
        return;
      if (isEditableTarget(event.target)) return;
      const insidePopup =
        event.target instanceof Node &&
        (ref.current?.contains(event.target) ?? false);
      // Keys typed into another dialog/menu (or with a modal open) are theirs.
      if (!insidePopup && (isInsideOverlay(event.target) || isModalOpen()))
        return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        onCycle(1);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        onCycle(-1);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        onPick(activeIndex);
        return;
      }
    };
    const handlePressOutside = (event: PointerEvent): void => {
      // Alt+click cycles through the open stack, so the canvas answers it.
      if (event.altKey || ref.current?.contains(event.target as Node)) return;
      onClose();
    };
    window.addEventListener("keydown", handleKey);
    // Not "mousedown": the canvas cancels that one to keep the focus.
    window.addEventListener("pointerdown", handlePressOutside, true);
    return () => {
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("pointerdown", handlePressOutside, true);
    };
  }, [activeIndex, onCycle, onClose, onPick]);

  if (items.length === 0) return null;

  return (
    <div
      ref={ref}
      role="listbox"
      aria-label="Items under the pointer"
      className="pointer-events-auto fixed z-50 min-w-[220px] rounded-float border border-border bg-surface-raised py-1 text-xs text-text-strong shadow-xl"
      style={{ left: screenX + 6, top: screenY + 6 }}
    >
      <div className="border-b border-border px-2 py-1 text-[10px] uppercase tracking-wide text-text-caps">
        {items.length} items · Alt+click cycles · ↑↓ + Enter
      </div>
      {items.map((item, index) => (
        <button
          key={index}
          type="button"
          role="option"
          aria-selected={index === activeIndex}
          onClick={() => onPick(index)}
          className={`flex w-full items-center gap-2 px-2 py-1 text-left transition-colors ${
            index === activeIndex
              ? "bg-surface-selected text-text-strong"
              : "hover:bg-surface-hover"
          }`}
        >
          <span
            aria-hidden
            className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm"
            style={{ backgroundColor: kindColor(item.candidate) }}
          />
          <span className="truncate">{item.label}</span>
        </button>
      ))}
    </div>
  );
}

function kindColor(c: PcbHitCandidate): string {
  switch (c.kind) {
    case "pad":
      return "#f59e0b";
    case "trace":
      return "#ff5757";
    case "via":
      return "#34d058";
    case "placement":
      // --selection (dark)
      return "#33d1ff";
    case "zone":
      return "#22c55e";
    case "keepout":
      // matches KEEPOUT_COLOR in layers/KeepoutLayer.tsx
      return "#c084fc";
  }
}

export function formatCandidateLabel(
  c: PcbHitCandidate,
  projection: Pick<DesignerPcbProjection, "netNames" | "placements"> | null,
): string {
  const parts = (...names: ReadonlyArray<string | null | undefined>): string =>
    names.filter(Boolean).join(" · ");
  const net = (id: string | null | undefined): string | null =>
    id ? (projection?.netNames[id] ?? null) : null;
  switch (c.kind) {
    case "pad": {
      const part = projection?.placements.find(
        (placement) => placement.id === c.hit.placementId,
      );
      return parts(`Pad ${c.hit.padNumber}`, part?.reference);
    }
    case "trace":
      return parts("Trace", net(c.hit.trace.netId), layerName(c.hit.trace.layer));
    case "via":
      return parts("Via", net(c.via.netId));
    case "placement":
      return parts("Part", c.placement.reference);
    case "zone":
      return parts(c.zone.name ?? "Zone", layerName(c.zone.layer));
    case "keepout":
      return c.keepout.name ?? "Keepout";
  }
}
