import type { ReactElement, ReactNode } from "react";
import { GridControls } from "./GridControls";
import type { GridEditor } from "../stores/grid-prefs";
import { StatusBar, StatusSegment } from "@shared/frontend/ui/status-bar";
import { SeverityDiamond } from "@shared/frontend/ui/severity-diamond";
import { usePcbCursorStore } from "../pcb/pcb-cursor-store";
import { useSchematicCursorStore } from "../stores/schematic-cursor-store";

interface DesignerStatusBarProps {
  /** Snap/grid pitch; omit when the editor has no grid snapping in effect. */
  gridMm?: number;
  gridEditor?: GridEditor;
  /** Percent. Left out in views without a canvas. */
  zoom?: number;
  selection: string;
  /**
   * Findings of the last check. `null` = the check has not run; that is said in
   * words, because a 0 would read as "checked and clean".
   */
  drcCount: number | null;
  /** The worst severity in `drcCount`; it colours the segment. */
  drcSeverity?: "error" | "warning";
  /** A check is queued or running. */
  drcRunning?: boolean;
  /** Opens the list of findings, where the check is started. */
  onDrcClick: () => void;
  /** Unread news of the check panel, next to its segment. */
  drcNews?: ReactNode;
  /** Parts with no usable footprint (PCB only); chip hidden when 0/absent. */
  unresolvedFootprintCount?: number;
  /** Click handler for the unresolved-footprint chip (select + frame). */
  onUnresolvedFootprintsClick?: () => void;
  /** Label for the violation-count segment — "ERC" on the schematic. */
  drcLabel?: string;
  /** Render the X / Y cursor segments. */
  showCursor?: boolean;
  /** Which editor's cursor store the X / Y readout subscribes to. */
  cursorSource?: "pcb" | "schematic";
  /** Edits sent but not yet confirmed by the backend. */
  savingCount?: number;
  /** Contextual tool hint; fills the remaining width. */
  hint?: string;
  /** Trailing unit segment. */
  unit?: string;
}

function formatMm(value: number): string {
  return value.toFixed(3);
}

function CursorSegment({
  point,
}: {
  point: { xMm: number; yMm: number } | null;
}): ReactElement {
  return (
    <StatusSegment className="shrink-0">
      <span className="text-text-caps">X</span>
      <span
        className="w-[9ch] shrink-0 truncate text-right tabular-nums text-text-strong"
        title={point ? formatMm(point.xMm) : undefined}
      >
        {point ? formatMm(point.xMm) : "—"}
      </span>
      <span className="text-text-caps">Y</span>
      <span
        className="w-[9ch] shrink-0 truncate text-right tabular-nums text-text-strong"
        title={point ? formatMm(point.yMm) : undefined}
      >
        {point ? formatMm(point.yMm) : "—"}
      </span>
    </StatusSegment>
  );
}

/**
 * X / Y cursor segments. Each variant subscribes to its editor's cursor store
 * itself so pointer moves re-render only this segment, never the editor shell.
 * Two components rather than one with a conditional hook call.
 */
function PcbCursorReadout(): ReactElement {
  return <CursorSegment point={usePcbCursorStore((s) => s.point)} />;
}

function SchematicCursorReadout(): ReactElement {
  return <CursorSegment point={useSchematicCursorStore((s) => s.point)} />;
}

/** 22px editor status bar (design D2 §9). */
export function DesignerStatusBar({
  gridMm,
  gridEditor,
  zoom,
  selection,
  drcCount,
  onDrcClick,
  unresolvedFootprintCount,
  onUnresolvedFootprintsClick,
  drcSeverity = "error",
  drcRunning = false,
  drcNews,
  drcLabel = "DRC",
  showCursor = false,
  cursorSource = "pcb",
  savingCount = 0,
  hint = "",
  unit = "mm",
}: DesignerStatusBarProps): ReactElement {
  const drcStatus = drcRunning
    ? `${drcLabel} running…`
    : drcCount === null
      ? `${drcLabel} not run`
      : null;

  return (
    <StatusBar>
      {showCursor ? (
        cursorSource === "schematic" ? (
          <SchematicCursorReadout />
        ) : (
          <PcbCursorReadout />
        )
      ) : null}
      {gridEditor && <GridControls editor={gridEditor} />}
      {gridMm !== undefined && (
        <StatusSegment>
          <span className="text-text-caps">grid</span>
          <span className="text-text-strong">{gridMm.toFixed(2)} mm</span>
        </StatusSegment>
      )}
      {zoom !== undefined && (
        <StatusSegment>
          <span className="text-text-caps">zoom</span>
          <span className="text-text-strong">{zoom.toFixed(0)}%</span>
        </StatusSegment>
      )}
      <StatusSegment flex sans className="text-text-tertiary">
        {hint}
      </StatusSegment>
      {savingCount > 0 ? (
        <StatusSegment sans className="text-text-tertiary">
          <span role="status">Saving design… {savingCount} pending</span>
        </StatusSegment>
      ) : null}
      {unresolvedFootprintCount !== undefined && unresolvedFootprintCount > 0 ? (
        <StatusSegment
          title="Parts with no usable footprint — nets on them cannot be routed"
          {...(onUnresolvedFootprintsClick
            ? {
                onClick: onUnresolvedFootprintsClick,
                "aria-label": `${unresolvedFootprintCount} unresolved footprints`,
              }
            : {})}
        >
          <SeverityDiamond severity="warning" />
          <span className="font-medium text-status-warning">
            {unresolvedFootprintCount}
          </span>
          <span className="text-text-caps">
            unresolved {unresolvedFootprintCount === 1 ? "footprint" : "footprints"}
          </span>
        </StatusSegment>
      ) : null}
      {drcNews}
      <StatusSegment
        onClick={onDrcClick}
        title={`Show the ${drcLabel} results`}
        aria-label={drcStatus ?? `${drcCount} ${drcLabel}`}
      >
        {drcStatus ? (
          <span>{drcStatus}</span>
        ) : (
          <>
            <SeverityDiamond severity={drcCount ? drcSeverity : "info"} />
            <span
              className={
                !drcCount
                  ? undefined
                  : drcSeverity === "error"
                    ? "font-medium text-status-danger"
                    : "font-medium text-status-warning"
              }
            >
              {drcCount}
            </span>
            <span className="text-text-caps">{drcLabel}</span>
          </>
        )}
      </StatusSegment>
      <StatusSegment sans className="max-w-[240px] truncate">
        {selection}
      </StatusSegment>
      <StatusSegment>{unit}</StatusSegment>
    </StatusBar>
  );
}
