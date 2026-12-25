/**
 * Main-thread client of the DRC worker (execution contract 09 §2, §3): the
 * module's one `WorkerOwner`, and the entry file every owner spawns. A runaway
 * pour zone never reaches a checkpoint, so `CANCEL_GRACE_MS` after a cancel the
 * thread is terminated.
 */
import { Worker } from "node:worker_threads";
import type { DesignerPcbProjection, DrcReport } from "../../../sdks/designer";
import {
  rememberFill,
  type CopperFillResult,
} from "../../rendering/copper-fill/copper-fill-geometry";
import { DrcCancelledError, type DrcStage } from "../types";
import {
  CANCEL_GRACE_MS,
  type DrcWorkerDoneMessage,
  type DrcWorkerFilledMessage,
  type DrcWorkerFillRequest,
  type DrcWorkerProgressMessage,
  type DrcWorkerRequest,
  type DrcWorkerResponse,
} from "./protocol";
import { disposeAllWorkers, WorkerOwner } from "./worker-owner";

export interface DrcWorkerProgress {
  stage: DrcStage;
  index: number;
  total: number;
  violationsSoFar: number;
}

export interface DrcWorkerRunInput {
  projection: DesignerPcbProjection;
  /** `null` reproduces "no lookup" in the worker exactly (contract §2.2). */
  rawFootprints: Array<[string, Record<string, unknown>]> | null;
}

export interface DrcWorkerRunOptions {
  signal?: AbortSignal;
  onProgress?: (progress: DrcWorkerProgress) => void;
}

type DrcWorkerMessageListener = (message: DrcWorkerResponse) => void;
type DrcWorkerErrorListener = (error: Error) => void;
type DrcWorkerExitListener = (exitCode: number) => void;

/** The subset of `node:worker_threads`' `Worker` this client uses. */
export interface DrcWorkerLike {
  postMessage(message: DrcWorkerRequest | DrcWorkerFillRequest): void;
  on(event: "message", listener: DrcWorkerMessageListener): unknown;
  on(event: "error", listener: DrcWorkerErrorListener): unknown;
  on(event: "exit", listener: DrcWorkerExitListener): unknown;
  off(event: "message", listener: DrcWorkerMessageListener): unknown;
  off(event: "error", listener: DrcWorkerErrorListener): unknown;
  off(event: "exit", listener: DrcWorkerExitListener): unknown;
  terminate(): unknown;
}

export type DrcWorkerFactory = (entry: URL | string) => DrcWorkerLike;

const defaultFactory: DrcWorkerFactory = (entry) => new Worker(entry);

let factory: DrcWorkerFactory = defaultFactory;
let overrideEntry: URL | string | null = null;

/**
 * The ONE bundler-aware seam (contract 09 §2.1):
 *
 * - Bun: transpiles a `.ts` worker entry natively.
 * - Node running source through tsx: a source-only bootstrap registers the
 *   worker's TypeScript loader before importing the engine.
 * - The tsup CJS bundle: `import.meta.url` is defined to the bundle entry's
 *   own file URL, so `./drc-worker.js` resolves next to it — `dist/main/`.
 * - Electron (dev and packaged): `backend-server.ts` sets the absolute path
 *   explicitly, because packaged the entry lives in `app.asar.unpacked`.
 */
export function resolveDrcWorkerEntry(): URL | string {
  if (overrideEntry !== null) return overrideEntry;
  if (process.versions.bun) return new URL("./drc-worker.ts", import.meta.url);
  const source = new URL(import.meta.url).pathname.endsWith(".ts");
  return new URL(
    source ? "./drc-worker-node.mjs" : "./drc-worker.js",
    import.meta.url,
  );
}

/** Overrides the entry for the NEXT spawn; call before the first run. */
export function setDrcWorkerEntry(entry: URL | string | null): void {
  overrideEntry = entry;
}

/**
 * Substitutes the transport so lifecycle tests can hold, stall or crash a
 * worker. `null` restores the real one. Applies to the NEXT spawn, so tests
 * dispose first. Never called in production.
 */
export function setDrcWorkerFactoryForTesting(
  next: DrcWorkerFactory | null,
): void {
  factory = next ?? defaultFactory;
}

const owner = new WorkerOwner<
  DrcWorkerRunInput | { fillKeys: string[] },
  DrcWorkerProgress,
  DrcReport | CopperFillResult[],
  DrcWorkerRequest | DrcWorkerFillRequest,
  DrcWorkerProgressMessage,
  DrcWorkerDoneMessage | DrcWorkerFilledMessage
>({
  name: "DRC worker",
  runIdPrefix: "drc",
  cancelGraceMs: CANCEL_GRACE_MS,
  resolveEntry: resolveDrcWorkerEntry,
  spawn: (entry) => factory(entry),
  request: (runId, input, cancel) =>
    "fillKeys" in input
      ? { type: "fill", runId, keys: input.fillKeys }
      : {
          type: "run",
          runId,
          projection: input.projection,
          rawFootprints: input.rawFootprints,
          cancel,
        },
  progress: ({ stage, index, total, violationsSoFar }) => ({
    stage,
    index,
    total,
    violationsSoFar,
  }),
  result: (message) => ("fills" in message ? message.fills : message.report),
  cancelled: (detail) => new DrcCancelledError(detail),
  // A caller that cancelled never gets a report.
  keepResultAfterCancel: false,
});

/**
 * Runs the engine on the worker and resolves with a report byte-identical to
 * `runDrc(projection, { lookupRawFootprint })` (contract §6). Runs are FIFO,
 * one at a time; `signal` cancels a queued or running one.
 */
export async function runDrcOnWorker(
  input: DrcWorkerRunInput,
  opts: DrcWorkerRunOptions = {},
): Promise<DrcReport> {
  checks += 1;
  try {
    return (await owner.run(input, opts)) as DrcReport;
  } finally {
    checks -= 1;
  }
}

/** Checks that run or wait: a fill behind them would take longer than one here. */
let checks = 0;

/** Below this much input the fill itself is quicker than the way to the worker. */
const MIN_FILL_INPUT = 100_000;

const filling = new Map<string, Promise<void>>();

/**
 * Has the worker answer these keys (`missingFillKey`), so that the fill kernel
 * finds them in its memory. It never fails: what the worker did not answer, the
 * kernel computes when it is asked. Callers that want the same fill at the same
 * time wait for one answer.
 */
export async function fillOnDrcWorker(keys: readonly string[]): Promise<void> {
  const fresh = keys.filter((key) => !filling.has(key));
  const size = fresh.reduce((sum, key) => sum + key.length, 0);
  if (checks === 0 && size >= MIN_FILL_INPUT) {
    const job = owner
      .run({ fillKeys: fresh })
      .then(
        (results) =>
          (results as CopperFillResult[]).forEach((result, i) =>
            rememberFill(fresh[i]!, result),
          ),
        () => undefined,
      )
      .finally(() => fresh.forEach((key) => filling.delete(key)));
    for (const key of fresh) filling.set(key, job);
  }
  await Promise.all(keys.map((key) => filling.get(key)));
}

/**
 * Terminates every worker spawned from the entry above — the DRC's and the
 * autorouter's — and rejects everything in flight. Tests call it in `afterAll`;
 * Electron calls it before closing the backend runtime.
 */
export async function disposeDrcWorker(): Promise<void> {
  await disposeAllWorkers();
}
