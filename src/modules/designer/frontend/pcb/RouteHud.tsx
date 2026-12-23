import { useEffect, useRef, type ReactElement } from "react";
import { RotateCcw } from "lucide-react";
import { PcbCanvasNotice } from "./PcbCanvasNotice";
import type { RouteHudModel } from "./tools/route-hud-model";

interface RouteHudStatusProps {
  /** Null while the route tool is idle (no active session). */
  model: RouteHudModel | null;
  /** Inline custom-width editor (opened by Alt+W or clicking the width). */
  widthInputOpen: boolean;
  onOpenWidthInput: () => void;
  onWidthInputSubmit: (widthMm: number) => void;
  onWidthInputClose: (restoreFocus?: boolean) => void;
  /** Shown when widthSource !== "netclass" — one click back to the class. */
  onResetWidthToNetClass: () => void;
}

interface RouteNoticesProps {
  /** Non-null after a finish attempt was blocked by the DRC commit gate. */
  blockedConflictCount: number | null;
  /** Session-scoped override: commit despite DRC conflicts. */
  allowDrcViolations: boolean;
  onToggleAllowDrcViolations: () => void;
  /** Active auto-finish proposal (dimmed path awaiting explicit accept). */
  autoFinishProposal?: { lengthMm: number; targetName: string | null } | null;
  onAcceptAutoFinish: () => void;
  onDismissAutoFinish: () => void;
  /** Transient auto-finish failure notice ("No clean path — route manually"). */
  autoFinishNotice?: string | null;
  /** Transient route refusal ("Via blocked by keepout ..."); nothing changed. */
  routeNotice?: string | null;
}

function formatMm(value: number): string {
  return value >= 100 ? value.toFixed(0) : value.toFixed(2);
}

/**
 * Live route status shown at the right end of the parameter row. Always
 * answers: which net, what width and WHY (source badge), how long so far, and
 * whether the ghost is DRC-clean. Idle shows the entry prompt.
 */
export function RouteHudStatus({
  model,
  widthInputOpen,
  onOpenWidthInput,
  onWidthInputSubmit,
  onWidthInputClose,
  onResetWidthToNetClass,
}: RouteHudStatusProps): ReactElement {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (widthInputOpen) inputRef.current?.select();
  }, [widthInputOpen]);

  if (!model) {
    return (
      <span
        role="status"
        aria-label="Route tool"
        className="truncate font-sans text-text-tertiary"
      >
        Route — click a pad to start · Esc exit
      </span>
    );
  }

  const clean = model.drcConflictCount === 0;
  const widthBadge =
    model.widthSource === "netclass"
      ? `netclass${model.netClassName ? ` '${model.netClassName}'` : ""}`
      : model.widthSource;

  return (
    <span
      role="region"
      aria-label="Route status"
      className="ml-auto flex min-w-0 items-center gap-2.5 whitespace-nowrap"
    >
      {/* Everything but the verdict may shrink; the verdict is never cut. */}
      <span className="flex min-w-0 items-center gap-2.5 overflow-hidden">
        <span className="text-text-caps">Net</span>
        <span className="font-medium text-text-strong">
          {model.netName ?? "no net"}
        </span>
        {widthInputOpen ? (
          <input
            ref={inputRef}
            type="number"
            step={0.05}
            min={0.01}
            defaultValue={model.widthMm}
            aria-label="Trace width (mm)"
            className="h-[20px] w-16 rounded-control border border-border-control bg-surface-input px-1 text-2xs text-text-strong outline-none"
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                const next = Number(e.currentTarget.value);
                if (Number.isFinite(next) && next > 0) {
                  onWidthInputSubmit(next);
                }
                onWidthInputClose(true);
              }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onWidthInputClose(true);
              }
            }}
            onBlur={() => onWidthInputClose()}
          />
        ) : (
          <button
            type="button"
            className="flex items-center gap-1 rounded-control px-1 transition-colors hover:bg-surface-hover hover:text-text-strong"
            title="Set custom width (Alt+W)"
            onClick={onOpenWidthInput}
          >
            {formatMm(model.widthMm)} mm
            <span className="text-text-disabled">· {widthBadge}</span>
          </button>
        )}
        {model.widthSource !== "netclass" ? (
          <button
            type="button"
            aria-label="Reset width to net class"
            title="Reset width to net class"
            className="rounded-control p-0.5 text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-strong"
            onClick={onResetWidthToNetClass}
          >
            <RotateCcw size={11} />
          </button>
        ) : null}
        {model.lengthTarget ? (
          <span
            title={`Length match '${model.lengthTarget.groupName}' — net total vs target ±${model.lengthTarget.toleranceMm.toFixed(2)} mm${
              model.lengthTarget.pathDefined
                ? ""
                : " (approximate: the net has no single routed path yet)"
            }`}
            className={
              Math.abs(
                model.lengthTarget.totalMm - model.lengthTarget.targetMm,
              ) <= model.lengthTarget.toleranceMm
                ? "font-medium text-status-success"
                : "font-medium text-status-warning"
            }
          >
            {model.lengthTarget.pathDefined ? "" : "≈"}
            {model.lengthTarget.totalMm.toFixed(1)} /{" "}
            {model.lengthTarget.targetMm.toFixed(1)} mm
          </span>
        ) : (
          <span className="text-text-tertiary">
            {model.lengthMm.toFixed(1)} mm
          </span>
        )}
        {model.detourActive ? (
          <span
            title="Ghost is bending around an obstacle (walkaround)"
            className="rounded-control border border-border-control px-1.5 text-2xs font-medium text-status-info"
          >
            detour
          </span>
        ) : null}
      </span>
      <span
        data-testid="route-verdict"
        className={`shrink-0 font-medium ${
          clean ? "text-status-success" : "text-drc-error-text"
        }`}
      >
        {clean
          ? "clear"
          : `${model.drcConflictCount} conflict${model.drcConflictCount === 1 ? "" : "s"}`}
      </span>
      {model.drcWarningCount > 0 ? (
        <span
          title="Warnings never block a route"
          className="shrink-0 text-text-tertiary"
        >
          {model.drcWarningCount} warning
          {model.drcWarningCount === 1 ? "" : "s"}
        </span>
      ) : null}
    </span>
  );
}

/** What the route tool has to say or ask, shown on top of the canvas. */
export function RouteNotices({
  blockedConflictCount,
  allowDrcViolations,
  onToggleAllowDrcViolations,
  autoFinishProposal = null,
  onAcceptAutoFinish,
  onDismissAutoFinish,
  autoFinishNotice = null,
  routeNotice = null,
}: RouteNoticesProps): ReactElement {
  return (
    <>
      {autoFinishProposal ? (
        <PcbCanvasNotice
          actions={[
            { label: "Enter accept", onClick: onAcceptAutoFinish },
            { label: "Esc dismiss", onClick: onDismissAutoFinish },
          ]}
        >
          Proposed path
          {autoFinishProposal.targetName
            ? ` to ${autoFinishProposal.targetName}`
            : ""}{" "}
          ({autoFinishProposal.lengthMm.toFixed(1)} mm)
        </PcbCanvasNotice>
      ) : null}
      {autoFinishNotice ? (
        <PcbCanvasNotice tone="warning">{autoFinishNotice}</PcbCanvasNotice>
      ) : null}
      {blockedConflictCount !== null && !allowDrcViolations ? (
        <PcbCanvasNotice
          tone="danger"
          actions={[
            { label: "allow violations", onClick: onToggleAllowDrcViolations },
          ]}
        >
          Commit blocked: {blockedConflictCount} DRC conflict
          {blockedConflictCount === 1 ? "" : "s"} — fix the route or
        </PcbCanvasNotice>
      ) : null}
      {routeNotice ? (
        <PcbCanvasNotice tone="danger">{routeNotice}</PcbCanvasNotice>
      ) : null}
      {allowDrcViolations ? (
        <PcbCanvasNotice
          tone="warning"
          actions={[
            { label: "re-enable gate", onClick: onToggleAllowDrcViolations },
          ]}
        >
          DRC override ON — commits may violate design rules
        </PcbCanvasNotice>
      ) : null}
    </>
  );
}
