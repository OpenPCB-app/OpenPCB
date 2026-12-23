import type { ReactElement } from "react";

/** Takes the composer's place in a chat the user cannot write to. */
export function ExternalSessionNote(): ReactElement {
  return (
    <p role="note" className="rounded-control border border-border bg-surface-section px-3 py-2 text-xs text-text-secondary">
      Read-only: an external client drives this session.
    </p>
  );
}
