import type { ReactElement } from "react";
import { PcbParamRow } from "./PcbTopToolbar";

export interface BundleHudModel {
  /** Collected pad count. */
  padCount: number;
  /** Distinct net names in the bundle (display order). */
  netNames: string[];
  /** True once the centerline has waypoints (collection locked). */
  routing: boolean;
  pitchMm: number;
  /** Detected `_P/_N` / `+/-` pair (N=2). */
  diffPair: boolean;
}

/**
 * Parameter-row content for bundle routing: collection progress, pitch and
 * pair detection. Idle shows the entry prompt.
 */
export function BundleHud({
  model,
}: {
  model: BundleHudModel | null;
}): ReactElement {
  if (!model) {
    return (
      <PcbParamRow tool="Bundle">
        <span
          role="status"
          aria-label="Bundle tool"
          className="truncate font-sans text-text-tertiary"
        >
          Bundle — click 2+ pads to collect, then click space to route them in
          parallel · Esc exit
        </span>
      </PcbParamRow>
    );
  }
  return (
    <PcbParamRow tool="Bundle">
      <span
        role="region"
        aria-label="Bundle status"
        className="flex min-w-0 flex-1 items-center gap-2.5"
      >
        <span className="font-medium text-text-strong">
          {model.padCount} pad{model.padCount === 1 ? "" : "s"}
          {model.diffPair ? " · diff pair" : ""}
        </span>
        {model.netNames.length > 0 ? (
          <span className="max-w-64 truncate text-text-tertiary">
            {model.netNames.join(", ")}
          </span>
        ) : null}
        <span className="text-text-tertiary">
          pitch {model.pitchMm.toFixed(2)} mm
        </span>
        {!model.routing && model.padCount < 2 ? (
          <span className="text-text-disabled">click more pads…</span>
        ) : null}
      </span>
    </PcbParamRow>
  );
}
