/**
 * Main-thread owner of one worker thread (execution contract 09 §2, §3): one
 * persistent worker, spawned lazily on the first run, runs serialised FIFO,
 * respawned after a crash or a hard cancel. Cancellation is cooperative first
 * (a shared flag the work reads) and hard second (`terminate()` after a grace
 * time).
 *
 * The DRC and the autorouter each hold their own instance over the SAME entry
 * file, so neither waits for the other.
 *
 * Every promise an owner hands out settles exactly once, inside this module —
 * nothing may surface as an unhandled rejection in Electron's main process (§3).
 */

/** Spawn budget: a worker that has not posted `ready` by then is unusable. */
const SPAWN_TIMEOUT_MS = 10_000;

export interface WorkerRunOptions<Progress> {
  signal?: AbortSignal;
  onProgress?: (progress: Progress) => void;
  /**
   * The caller wants nothing from this run once it is cancelled: it rejects, and
   * after this time at the latest its thread is free for the next one.
   */
  discardGraceMs?: number;
}

/** What every worker answers with, whatever the work is. */
export type OwnedWorkerResponse<ProgressMessage, DoneMessage> =
  | { type: "ready" }
  | (ProgressMessage & { type: "progress"; runId: string })
  | (DoneMessage & { type: "done"; runId: string })
  | { type: "cancelled"; runId: string }
  | { type: "error"; runId: string; message: string; stack?: string };

/** The subset of `node:worker_threads`' `Worker` an owner uses. */
export interface OwnedWorker<Request, Response> {
  postMessage(message: Request): void;
  on(event: "message", listener: (message: Response) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (exitCode: number) => void): unknown;
  off(event: "message", listener: (message: Response) => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
  off(event: "exit", listener: (exitCode: number) => void): unknown;
  terminate(): unknown;
}

export interface WorkerOwnerOptions<
  Input,
  Progress,
  Result,
  Request,
  ProgressMessage,
  DoneMessage,
> {
  /** Starts every worker failure message. */
  name: string;
  runIdPrefix: string;
  cancelGraceMs: number;
  resolveEntry: () => URL | string;
  spawn: (
    entry: URL | string,
  ) => OwnedWorker<Request, OwnedWorkerResponse<ProgressMessage, DoneMessage>>;
  request: (runId: string, input: Input, cancel: SharedArrayBuffer) => Request;
  progress: (message: ProgressMessage) => Progress;
  result: (message: DoneMessage) => Result;
  cancelled: (detail?: string) => Error;
  /**
   * A cancelled run still delivers what it has. It may take longer than the
   * grace to finish that, so every progress message starts the grace anew.
   */
  keepResultAfterCancel: boolean;
}

interface QueuedRun<Input, Progress, Result> {
  readonly input: Input;
  readonly onProgress: ((progress: Progress) => void) | undefined;
  readonly keepsResult: boolean;
  readonly graceMs: number;
  readonly resolve: (result: Result) => void;
  readonly reject: (error: Error) => void;
  detachAbort: () => void;
  settled: boolean;
  aborted: boolean;
  runId: string;
  /** Assigned when the run leaves the queue. */
  flag: Int32Array | null;
  /** True once the `run` message reached the worker. */
  posted: boolean;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

interface WorkerSpawn<Instance, Response> {
  readonly instance: Instance;
  readonly entry: URL | string;
  readonly ready: Promise<Instance>;
  resolveReady: ((instance: Instance) => void) | null;
  rejectReady: ((error: Error) => void) | null;
  timer: ReturnType<typeof setTimeout> | null;
  readonly onMessage: (message: Response) => void;
  readonly onError: (error: Error) => void;
  readonly onExit: (exitCode: number) => void;
}

const owners = new Set<{ dispose(): Promise<void> }>();

/** Terminates every worker of this process and rejects what is in flight. */
export async function disposeAllWorkers(): Promise<void> {
  await Promise.all([...owners].map((owner) => owner.dispose()));
}

export class WorkerOwner<
  Input,
  Progress,
  Result,
  Request,
  ProgressMessage,
  DoneMessage,
> {
  private spawned: WorkerSpawn<
    OwnedWorker<Request, OwnedWorkerResponse<ProgressMessage, DoneMessage>>,
    OwnedWorkerResponse<ProgressMessage, DoneMessage>
  > | null = null;
  private active: QueuedRun<Input, Progress, Result> | null = null;
  private readonly queue: QueuedRun<Input, Progress, Result>[] = [];
  private runCounter = 0;

  constructor(
    private readonly options: WorkerOwnerOptions<
      Input,
      Progress,
      Result,
      Request,
      ProgressMessage,
      DoneMessage
    >,
  ) {
    owners.add(this);
  }

  /** `signal` cancels a queued or running run. */
  run(input: Input, opts: WorkerRunOptions<Progress> = {}): Promise<Result> {
    if (opts.signal?.aborted) return Promise.reject(this.options.cancelled());
    return new Promise<Result>((resolve, reject) => {
      this.runCounter += 1;
      const run: QueuedRun<Input, Progress, Result> = {
        input,
        onProgress: opts.onProgress,
        keepsResult:
          this.options.keepResultAfterCancel &&
          opts.discardGraceMs === undefined,
        graceMs: opts.discardGraceMs ?? this.options.cancelGraceMs,
        resolve,
        reject,
        detachAbort: () => {},
        settled: false,
        aborted: false,
        runId: `${this.options.runIdPrefix}-${this.runCounter}`,
        flag: null,
        posted: false,
        graceTimer: null,
      };
      const signal = opts.signal;
      if (signal) {
        const onAbort = (): void => this.abortRun(run);
        signal.addEventListener("abort", onAbort, { once: true });
        run.detachAbort = () => signal.removeEventListener("abort", onAbort);
      }
      this.queue.push(run);
      this.pump();
    });
  }

  /** Terminates the worker and rejects everything in flight. */
  async dispose(): Promise<void> {
    const run = this.active;
    this.active = null;
    const queued = this.queue.splice(0, this.queue.length);
    const terminated = this.dropWorker();
    if (run) this.settleErr(run, this.options.cancelled("shutdown"));
    for (const pending of queued) {
      this.settleErr(pending, this.options.cancelled("shutdown"));
    }
    await terminated;
  }

  /** Every worker failure names its entry path — the first thing to check. */
  private workerError(entry: URL | string, detail: string): Error {
    return new Error(`${this.options.name} ${String(entry)}: ${detail}`);
  }

  /** Detaches and terminates the current worker; the next run respawns. */
  private dropWorker(error?: Error): Promise<void> {
    const current = this.spawned;
    this.spawned = null;
    if (!current) return Promise.resolve();
    if (current.timer !== null) {
      clearTimeout(current.timer);
      current.timer = null;
    }
    current.instance.off("message", current.onMessage);
    current.instance.off("error", current.onError);
    current.instance.off("exit", current.onExit);
    // A spawn dropped before `ready` must not leave `ensureWorker` pending
    // forever (it holds the queued run's input) — R1 #4.
    const rejectReady = current.rejectReady;
    current.resolveReady = null;
    current.rejectReady = null;
    rejectReady?.(
      error ?? this.workerError(current.entry, "dropped before ready"),
    );
    return Promise.resolve(current.instance.terminate()).then(
      () => undefined,
      () => undefined,
    );
  }

  /**
   * The worker died or never started. The spawn promise (if still pending) or
   * the active run takes the error; queued runs stay queued and respawn.
   */
  private handleWorkerFailure(error: Error): void {
    const pendingSpawn = this.spawned?.rejectReady ?? null;
    const run = this.active;
    void this.dropWorker(error);
    if (pendingSpawn) {
      // `startRun` awaits this and settles the run it belongs to.
      return;
    }
    if (run) {
      this.active = null;
      this.settleErr(run, error);
    }
    this.pump();
  }

  private cleanup(run: QueuedRun<Input, Progress, Result>): void {
    run.settled = true;
    run.detachAbort();
    if (run.graceTimer !== null) {
      clearTimeout(run.graceTimer);
      run.graceTimer = null;
    }
  }

  private settleOk(
    run: QueuedRun<Input, Progress, Result>,
    result: Result,
  ): void {
    if (run.settled) return;
    this.cleanup(run);
    run.resolve(result);
  }

  private settleErr(
    run: QueuedRun<Input, Progress, Result>,
    error: Error,
  ): void {
    if (run.settled) return;
    this.cleanup(run);
    run.reject(error);
  }

  private handleMessage(
    message: OwnedWorkerResponse<ProgressMessage, DoneMessage>,
  ): void {
    if (message.type === "ready") {
      const current = this.spawned;
      if (!current) return;
      if (current.timer !== null) {
        clearTimeout(current.timer);
        current.timer = null;
      }
      const resolveReady = current.resolveReady;
      current.resolveReady = null;
      current.rejectReady = null;
      resolveReady?.(current.instance);
      return;
    }

    const run = this.active;
    // A message from a run that was already hard-cancelled or crashed out.
    if (!run || run.settled || run.runId !== message.runId) return;

    switch (message.type) {
      case "progress":
        if (run.aborted && run.keepsResult) this.startGrace(run);
        // A cancelled caller gets no further progress; its promise is next.
        if (!run.aborted && run.onProgress) {
          // A listener that throws must not become an uncaught exception on the
          // main thread's message listener; progress is advisory.
          try {
            run.onProgress(this.options.progress(message));
          } catch {
            // ignore — the run and its promise are unaffected
          }
        }
        return;
      case "done":
        this.active = null;
        // An abort that landed after the last checkpoint still rejects, unless
        // the work keeps its partial results.
        if (run.aborted && !run.keepsResult) {
          this.settleErr(run, this.options.cancelled());
        } else this.settleOk(run, this.options.result(message));
        this.pump();
        return;
      case "cancelled":
        this.active = null;
        this.settleErr(run, this.options.cancelled());
        this.pump();
        return;
      case "error": {
        this.active = null;
        const error = new Error(message.message);
        // Keep the worker-side stack: it names the code that threw.
        if (message.stack) error.stack = message.stack;
        this.settleErr(run, error);
        this.pump();
        return;
      }
    }
  }

  private ensureWorker(): Promise<
    OwnedWorker<Request, OwnedWorkerResponse<ProgressMessage, DoneMessage>>
  > {
    type Instance = OwnedWorker<
      Request,
      OwnedWorkerResponse<ProgressMessage, DoneMessage>
    >;
    if (this.spawned) return this.spawned.ready;

    const entry = this.options.resolveEntry();
    let instance: Instance;
    try {
      instance = this.options.spawn(entry);
    } catch (error) {
      // Some runtimes reject a bad entry synchronously, others via `error`.
      const detail = error instanceof Error ? error.message : String(error);
      return Promise.reject(
        this.workerError(entry, `failed to spawn: ${detail}`),
      );
    }

    let resolveReady: (worker: Instance) => void = () => {};
    let rejectReady: (error: Error) => void = () => {};
    const ready = new Promise<Instance>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Only the run that triggered the spawn awaits `ready`; a failure that
    // happens with no run in flight must not surface as an unhandled rejection.
    void ready.catch(() => {});

    const created: WorkerSpawn<
      Instance,
      OwnedWorkerResponse<ProgressMessage, DoneMessage>
    > = {
      instance,
      entry,
      ready,
      resolveReady,
      rejectReady,
      timer: setTimeout(() => {
        this.handleWorkerFailure(
          this.workerError(
            entry,
            `posted no ready message within ${SPAWN_TIMEOUT_MS} ms`,
          ),
        );
      }, SPAWN_TIMEOUT_MS),
      onMessage: (message) => this.handleMessage(message),
      onError: (error) =>
        this.handleWorkerFailure(this.workerError(entry, error.message)),
      onExit: (exitCode) =>
        this.handleWorkerFailure(
          this.workerError(entry, `exited with code ${exitCode}`),
        ),
    };
    this.spawned = created;
    instance.on("message", created.onMessage);
    instance.on("error", created.onError);
    instance.on("exit", created.onExit);
    return ready;
  }

  private async startRun(
    run: QueuedRun<Input, Progress, Result>,
    cancel: SharedArrayBuffer,
  ): Promise<void> {
    let instance: Awaited<ReturnType<typeof this.ensureWorker>>;
    try {
      instance = await this.ensureWorker();
    } catch (error) {
      if (this.active === run) this.active = null;
      this.settleErr(
        run,
        error instanceof Error ? error : new Error(String(error)),
      );
      this.pump();
      return;
    }
    // Aborted or disposed while the worker was spawning.
    if (this.active !== run || run.settled) return;
    run.posted = true;
    try {
      instance.postMessage(this.options.request(run.runId, run.input, cancel));
    } catch (error) {
      // A thread that died between `ready` and this post, or an input the
      // structured clone refuses. Either way the run must settle, not hang.
      this.active = null;
      void this.dropWorker();
      this.settleErr(
        run,
        error instanceof Error ? error : new Error(String(error)),
      );
      this.pump();
    }
  }

  private pump(): void {
    if (this.active !== null) return;
    const run = this.queue.shift();
    if (!run) return;
    this.active = run;
    const cancel = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    run.flag = new Int32Array(cancel);
    void this.startRun(run, cancel);
  }

  /** Hard cancel: the work never reached a checkpoint in time (§3 step 2). */
  private hardCancel(run: QueuedRun<Input, Progress, Result>): void {
    if (run.settled || this.active !== run) return;
    this.active = null;
    void this.dropWorker();
    this.settleErr(run, this.options.cancelled());
    this.pump();
  }

  private abortRun(run: QueuedRun<Input, Progress, Result>): void {
    if (run.settled) return;
    run.aborted = true;

    if (this.active !== run) {
      const index = this.queue.indexOf(run);
      if (index >= 0) this.queue.splice(index, 1);
      this.settleErr(run, this.options.cancelled());
      return;
    }
    if (!run.posted) {
      // Nothing reached the worker; the spawn (if any) stays usable.
      this.active = null;
      this.settleErr(run, this.options.cancelled());
      this.pump();
      return;
    }
    // Cooperative first: the work reads this at its next checkpoint.
    Atomics.store(run.flag!, 0, 1);
    this.startGrace(run);
  }

  private startGrace(run: QueuedRun<Input, Progress, Result>): void {
    if (run.graceTimer !== null) clearTimeout(run.graceTimer);
    run.graceTimer = setTimeout(() => this.hardCancel(run), run.graceMs);
  }
}
