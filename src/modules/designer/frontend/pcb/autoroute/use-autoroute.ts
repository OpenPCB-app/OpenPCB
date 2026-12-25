import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DesignerBatchCommandsCommand,
  DesignerPcbProjection,
} from "../../../../../sdks";
import {
  CommandDeclinedError,
  LaneBlockedError,
  RevisionConflictError,
} from "../../../../../shared/frontend/commands/revision-command-queue";
import { toast } from "../../../../../shared/frontend/ui/toast-store";
import type { RouteFailure } from "../../../backend/routing/route-proposal";
import { DesignerApiProblemError, type createDesignerApi } from "../../api";
import type { PcbSelection } from "../pcb-selection";
import {
  autorouteScope,
  netsOfSelection,
  type AutorouteScope,
} from "./autoroute-scope";

export interface AutorouteResultView {
  routed: number;
  /** Of so many that were open. */
  total: number;
  failed: RouteFailure[];
  relaidNets: string[];
  /** As the run was asked for. */
  mayRemove: boolean;
}

export type AutorouteState =
  | {
      phase: "ready";
      notice: { tone: "info" | "warning"; text: string } | null;
    }
  | { phase: "running"; startedAt: number; connections: number }
  | {
      phase: "done";
      result: AutorouteResultView;
      /** The copper there was before, when the run changed it. */
      copperBefore: ReadonlySet<string> | null;
    };

const READY: AutorouteState = { phase: "ready", notice: null };

/** `wasSent`: the command was on its way, so an unknown error does not say what became of it. */
function stateAfter(error: unknown, wasSent: boolean): AutorouteState {
  if (error instanceof DOMException && error.name === "AbortError") {
    return {
      phase: "ready",
      notice: { tone: "info", text: "Cancelled. Nothing was changed." },
    };
  }
  const isStale =
    error instanceof RevisionConflictError ||
    (error instanceof DesignerApiProblemError &&
      error.code === "BOARD_CHANGED");
  const isRefused =
    !wasSent ||
    error instanceof CommandDeclinedError ||
    error instanceof LaneBlockedError;
  const message = error instanceof Error ? error.message : String(error);
  const text = isStale
    ? "The board changed while it was being routed, so nothing was routed."
    : isRefused
      ? `Nothing was routed. ${message}`
      : `The answer was lost, so look at the board before you route again. ${message}`;
  return { phase: "ready", notice: { tone: "warning", text } };
}

const copperIds = ({ traces, vias }: DesignerPcbProjection): string[] =>
  [...traces, ...vias].map(({ id }) => id);

/**
 * The state as far as it still fits the board: a result goes once its copper
 * was undone, and a failure once the user has dealt with it.
 */
function currentState(
  state: AutorouteState,
  projection: DesignerPcbProjection,
): AutorouteState {
  if (state.phase !== "done") return state;
  const { copperBefore, result } = state;
  if (
    copperBefore &&
    copperIds(projection).every((id) => copperBefore.has(id))
  ) {
    return READY;
  }
  const openNets = new Set(projection.ratsnest.map(({ netId }) => netId));
  const { partsToPlace } = autorouteScope(projection, null);
  const failed = result.failed.filter(
    (failure) =>
      openNets.has(failure.netId) &&
      (failure.partsToPlace.length === 0 ||
        failure.partsToPlace.some((part) => partsToPlace.includes(part))),
  );
  return { ...state, result: { ...result, failed } };
}

/** The local autorouter of the board editor: what it will route, and its one run at a time. */
export function useAutoroute({
  designId,
  projection,
  selection,
  pinnedNetId,
  proposeRoute,
  applyRoute,
  settled,
}: {
  designId: string | null;
  projection: DesignerPcbProjection | null;
  selection: PcbSelection;
  pinnedNetId: string | null;
  proposeRoute: ReturnType<typeof createDesignerApi>["proposeRoute"];
  /** Stores the route as one undo step on that revision, or throws. */
  applyRoute: (
    command: DesignerBatchCommandsCommand,
    revision: number,
  ) => Promise<void>;
  /** Resolves once the edits made so far are stored. */
  settled: (designId: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [mayRemove, setMayRemove] = useState(false);
  const [state, setState] = useState<AutorouteState>(READY);
  /**
   * What the last run was asked for, so that "Route again" means the same. It
   * holds until that is routed, or the selection changes after the run.
   */
  const [asked, setAsked] = useState<{
    netIds: ReadonlySet<string> | null;
  } | null>(null);
  const run = useRef<AbortController | null>(null);
  const latest = useRef(projection);
  latest.current = projection;

  useEffect(() => {
    if (!run.current) setAsked(null);
  }, [selection, pinnedNetId]);

  useEffect(
    () => () => {
      setState(READY);
      setAsked(null);
      if (!run.current) return;
      run.current.abort();
      run.current = null;
      toast.info("Autoroute stopped, because you left the board.");
    },
    [designId],
  );

  const target = useMemo(() => {
    if (!open || !projection) return null;
    if (
      asked &&
      (state.phase === "running" ||
        autorouteScope(projection, asked.netIds).connections > 0)
    ) {
      return asked;
    }
    const nets = netsOfSelection(projection, selection);
    if (nets.size === 0 && pinnedNetId) nets.add(pinnedNetId);
    return { netIds: nets.size > 0 ? nets : null };
  }, [open, projection, asked, state.phase, selection, pinnedNetId]);
  const scope = useMemo<AutorouteScope | null>(
    () => target && projection && autorouteScope(projection, target.netIds),
    [target, projection],
  );

  const shown = useMemo(
    () => (projection ? currentState(state, projection) : state),
    [state, projection],
  );

  const start = useCallback(
    async (askedNets: ReadonlySet<string> | null): Promise<void> => {
      if (!designId || !projection || run.current) return;
      const { netIds, connections } = autorouteScope(projection, askedNets);
      if (connections === 0) return;
      const abort = new AbortController();
      run.current = abort;
      const finish = (next: AutorouteState): void => {
        if (run.current !== abort) return;
        run.current = null;
        setState(next);
      };
      setAsked({ netIds: askedNets });
      setState({ phase: "running", startedAt: Date.now(), connections });
      let wasSent = false;
      try {
        await settled(designId);
        const { command, revision, routed, failed, relaidNets } =
          await proposeRoute(
            designId,
            { ...(netIds ? { netIds } : {}), mayRemove },
            abort.signal,
          );
        abort.signal.throwIfAborted();
        const copperBefore =
          command && latest.current ? new Set(copperIds(latest.current)) : null;
        if (command) {
          wasSent = true;
          await applyRoute(command, revision);
        }
        const total = routed + failed.length;
        finish({
          phase: "done",
          result: { routed, total, failed, relaidNets, mayRemove },
          copperBefore,
        });
      } catch (error) {
        finish(stateAfter(error, wasSent));
      }
    },
    [designId, projection, mayRemove, proposeRoute, applyRoute, settled],
  );

  const close = useCallback(() => {
    if (run.current) return;
    setOpen(false);
    setMayRemove(false);
    setAsked(null);
    setState(READY);
  }, []);

  return {
    open,
    state: shown,
    scope,
    isAgain: asked !== null && target === asked,
    mayRemove,
    setMayRemove,
    close,
    toggle: () => (open ? close() : setOpen(true)),
    start: () => {
      if (target) void start(target.netIds);
    },
    cancel: () => run.current?.abort(),
    /** Opens the panel and routes these nets at once. */
    routeNets: (netIds: ReadonlySet<string>) => {
      if (run.current) return;
      setOpen(true);
      void start(netIds);
    },
  };
}

export type Autoroute = ReturnType<typeof useAutoroute>;
