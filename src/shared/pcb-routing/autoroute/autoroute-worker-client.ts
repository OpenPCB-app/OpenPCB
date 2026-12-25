/**
 * Main-thread client of the autorouter's own worker (contract 16 §6). It spawns
 * the DRC worker's entry file, so there is one worker bundle to build and
 * package, but never shares the DRC's thread.
 */
import { Worker } from "node:worker_threads";
import type { DesignerPcbProjection } from "../../../sdks/designer";
import { resolveDrcWorkerEntry } from "../../drc/worker/drc-worker-client";
import {
  AUTOROUTE_CANCEL_GRACE_MS,
  type AutorouteWorkerDoneMessage,
  type AutorouteWorkerProgressMessage,
  type AutorouteWorkerRequest,
} from "../../drc/worker/protocol";
import {
  WorkerOwner,
  type WorkerRunOptions,
} from "../../drc/worker/worker-owner";
import type {
  AutorouteProgress,
  AutorouteRequest,
  AutorouteResult,
} from "./types";

export interface AutorouteWorkerInput {
  projection: DesignerPcbProjection;
  request: AutorouteRequest;
}

export class AutorouteCancelledError extends Error {
  constructor(message = "Autoroute run cancelled") {
    super(message);
    this.name = "AutorouteCancelledError";
  }
}

const owner = new WorkerOwner<
  AutorouteWorkerInput,
  AutorouteProgress,
  AutorouteResult,
  AutorouteWorkerRequest,
  AutorouteWorkerProgressMessage,
  AutorouteWorkerDoneMessage
>({
  name: "Autoroute worker",
  runIdPrefix: "autoroute",
  cancelGraceMs: AUTOROUTE_CANCEL_GRACE_MS,
  resolveEntry: resolveDrcWorkerEntry,
  spawn: (entry) => new Worker(entry),
  request: (runId, input, cancel) => ({
    type: "autoroute",
    runId,
    projection: input.projection,
    request: input.request,
    cancel,
  }),
  progress: (message) => message.progress,
  result: (message) => message.result,
  cancelled: (detail) => new AutorouteCancelledError(detail),
  keepResultAfterCancel: true,
});

/**
 * Resolves with what `planRoutes(projection, request)` returns. Runs are FIFO,
 * one at a time. A run cancelled while it works resolves with status
 * `cancelled` and the legal copper it had; one cancelled before it started, or
 * that had to be terminated, rejects with `AutorouteCancelledError`.
 */
export function runAutorouteOnWorker(
  input: AutorouteWorkerInput,
  opts: WorkerRunOptions<AutorouteProgress> = {},
): Promise<AutorouteResult> {
  return owner.run(input, opts);
}

/** Stops the autorouter's worker only; `disposeDrcWorker` stops both. */
export function disposeAutorouteWorker(): Promise<void> {
  return owner.dispose();
}
