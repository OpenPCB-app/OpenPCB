import { X } from "lucide-react";
import { useEffect, useId, useState, type ReactElement } from "react";
import { Banner } from "@shared/frontend/ui/banner";
import { Button } from "@shared/frontend/ui/button";
import { Checkbox } from "@shared/frontend/ui/checkbox";
import { FOCUS_RING } from "@shared/frontend/ui/focus";
import { IconButton } from "@shared/frontend/ui/icon-button";
import { Spinner } from "@shared/frontend/ui/spinner";
import type { PcbPointMm } from "../../../../../sdks";
import type { AutorouteScope } from "./autoroute-scope";
import {
  elapsedText,
  failureRows,
  nothingOpenText,
  relaidText,
  resultText,
  scopeText,
  waitingText,
} from "./autoroute-text";
import type { Autoroute, AutorouteResultView } from "./use-autoroute";

/** `coveredPx`: how much of the canvas the panel hides, from the right. */
type ShowPlace = (
  at: PcbPointMm,
  netId: string | null,
  coveredPx: number,
) => void;

/** Routes what is open, and says what came of it. */
export function PcbRoutePanel({
  autoroute,
  onShowPlace,
}: {
  autoroute: Autoroute;
  onShowPlace: ShowPlace;
}): ReactElement | null {
  const titleId = useId();
  const { open, state, scope, close } = autoroute;
  if (!open || !scope) return null;
  const isRunning = state.phase === "running";
  return (
    <section
      aria-labelledby={titleId}
      data-testid="pcb-route-panel"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || isRunning) return;
        event.stopPropagation();
        close();
      }}
      className="absolute right-12 top-2 z-20 flex max-h-[calc(100%-6rem)] w-72 flex-col gap-2 rounded-float border border-border bg-surface-raised p-3 text-xs text-text shadow-float"
    >
      <header className="flex h-5 items-center justify-between">
        <h2 id={titleId} className="font-semibold text-text-strong">
          Autoroute
        </h2>
        {isRunning ? null : (
          <IconButton
            label="Close"
            size="sm"
            variant="ghost"
            tooltip={false}
            onClick={close}
          >
            <X />
          </IconButton>
        )}
      </header>
      {isRunning ? (
        <Running
          startedAt={state.startedAt}
          connections={state.connections}
          onCancel={autoroute.cancel}
        />
      ) : (
        <>
          {state.phase === "done" ? (
            <Result result={state.result} onShowPlace={onShowPlace} />
          ) : state.notice ? (
            <Banner tone={state.notice.tone} role="status">
              {state.notice.text}
            </Banner>
          ) : null}
          <Start autoroute={autoroute} scope={scope} />
        </>
      )}
    </section>
  );
}

function Start({
  autoroute: { state, isAgain, mayRemove, setMayRemove, start },
  scope,
}: {
  autoroute: Autoroute;
  scope: AutorouteScope;
}): ReactElement | null {
  const what = scopeText(scope);
  if (what === null) {
    // The result above already says that all is routed.
    if (state.phase === "done") return null;
    return (
      <p role="status" className="text-text-secondary">
        {nothingOpenText(scope)}
      </p>
    );
  }
  const isSaidAbove =
    state.phase === "done" &&
    state.result.failed.some(({ reason }) => reason === "part-not-on-board");
  const waiting = isSaidAbove ? null : waitingText(scope);
  return (
    <div className="flex shrink-0 flex-col gap-2">
      <div>
        <p className="text-text-strong">{what}</p>
        {scope.netIds ? (
          <p className="text-text-secondary">
            Clear the selection to route the whole board.
          </p>
        ) : null}
      </div>
      {waiting ? <Banner tone="warning">{waiting}</Banner> : null}
      <Checkbox
        checked={mayRemove}
        onChange={(event) => setMayRemove(event.target.checked)}
        label={
          <span className="block whitespace-normal">
            Lay existing tracks anew where they are in the way
          </span>
        }
        className="items-start"
      />
      <Button
        variant="primary"
        disabled={scope.waiting === scope.connections}
        onClick={start}
      >
        {isAgain ? "Route again" : "Route"}
      </Button>
    </div>
  );
}

function Running({
  startedAt,
  connections,
  onCancel,
}: {
  startedAt: number;
  connections: number;
  onCancel: () => void;
}): ReactElement {
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <>
      <div className="flex items-center gap-2">
        <Spinner size="sm" label="Routing" />
        <span className="flex-1">
          {connections === 1
            ? "Routing 1 connection…"
            : `Routing ${connections} connections…`}
        </span>
        <span
          data-testid="pcb-route-elapsed"
          className="tabular-nums text-text-secondary"
        >
          {elapsedText(now - startedAt)}
        </span>
      </div>
      <Button onClick={onCancel}>Cancel</Button>
    </>
  );
}

function coveredPx(inPanel: Element): number {
  const panel = inPanel.closest<HTMLElement>("section")!;
  return (panel.offsetParent?.clientWidth ?? 0) - panel.offsetLeft;
}

function Result({
  result: { routed, total, failed, relaidNets, mayRemove },
  onShowPlace,
}: {
  result: AutorouteResultView;
  onShowPlace: ShowPlace;
}): ReactElement {
  const relaid = relaidText(relaidNets);
  const rows = failureRows(failed, mayRemove);
  return (
    <>
      <div role="status">
        <p className="font-medium text-text-strong">
          {resultText(routed, total)}
        </p>
        {relaid ? <p className="text-text-secondary">{relaid}</p> : null}
      </div>
      {rows.length > 0 ? (
        <ul
          aria-label="Not routed"
          className="-mx-1 flex min-h-0 flex-col overflow-y-auto"
        >
          {rows.map(({ key, title, text, netId, place }) => {
            const body = (
              <>
                <span className="block font-medium text-text-strong">
                  {title}
                </span>
                <span className="block text-text-secondary">{text}</span>
              </>
            );
            return (
              <li key={key} className="border-t border-border">
                {place ? (
                  <button
                    type="button"
                    title="Show the place on the board"
                    onClick={(event) =>
                      onShowPlace(place, netId, coveredPx(event.currentTarget))
                    }
                    className={`w-full rounded-control px-1 py-1.5 text-left transition-colors hover:bg-surface-hover ${FOCUS_RING}`}
                  >
                    {body}
                  </button>
                ) : (
                  <div className="px-1 py-1.5">{body}</div>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </>
  );
}
