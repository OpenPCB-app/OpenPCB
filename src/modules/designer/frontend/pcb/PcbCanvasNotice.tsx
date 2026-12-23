import type { ReactElement, ReactNode } from "react";

const TONE_CLASS = {
  info: "border-border text-text-secondary",
  warning: "border-status-warning/50 text-status-warning",
  danger: "border-status-danger/60 text-status-danger",
} as const;

/** Everything the PCB view has to say, on top of the canvas so it never resizes. */
export function PcbCanvasNotices({
  children,
}: {
  children: ReactNode;
}): ReactElement {
  return (
    <div className="pointer-events-none absolute inset-x-0 top-2 z-30 flex flex-col items-center gap-1 px-3">
      {children}
    </div>
  );
}

export function PcbCanvasNotice({
  tone = "info",
  testId,
  actions,
  children,
}: {
  tone?: keyof typeof TONE_CLASS;
  testId?: string;
  actions?: ReadonlyArray<{ label: string; onClick: () => void }>;
  children: ReactNode;
}): ReactElement {
  return (
    <div
      data-testid={testId}
      onPointerDown={(event) => event.stopPropagation()}
      className={`pointer-events-auto flex items-center gap-2 rounded-control border bg-surface-raised px-2.5 py-1 text-[11px] shadow-float ${TONE_CLASS[tone]}`}
    >
      <span role={tone === "danger" ? "alert" : "status"}>{children}</span>
      {actions?.map((action) => (
        <button
          key={action.label}
          type="button"
          onClick={action.onClick}
          className="shrink-0 rounded-control border border-border-control px-1.5 text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-strong"
        >
          {action.label}
        </button>
      ))}
    </div>
  );
}
