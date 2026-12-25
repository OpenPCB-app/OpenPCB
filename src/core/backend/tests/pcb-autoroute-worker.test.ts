import { afterAll, describe, expect, test } from "bun:test";
import {
  disposeDrcWorker,
  runDrcOnWorker,
} from "../../../shared/drc/worker/drc-worker-client";
import { runDrc } from "../../../shared/drc/drc-engine";
import {
  WorkerOwner,
  type OwnedWorkerResponse,
} from "../../../shared/drc/worker/worker-owner";
import {
  planRoutes,
  type AutorouteProgress,
} from "../../../shared/pcb-routing/autoroute";
import {
  AutorouteCancelledError,
  disposeAutorouteWorker,
  runAutorouteOnWorker,
} from "../../../shared/pcb-routing/autoroute/autoroute-worker-client";
import {
  benchBoard,
  expectClean,
  timeless,
} from "./helpers/autoroute-fixtures";

const TIMEOUT_MS = 180_000;

const small = {
  projection: benchBoard(7),
  request: {
    connections: {
      kind: "nets" as const,
      netIds: Array.from({ length: 12 }, (_, i) => `n${i + 1}`),
    },
    timeLimitMs: 600_000,
  },
};
const large = {
  projection: benchBoard(7),
  request: {
    connections: { kind: "all" as const },
    excludeNetIds: ["GND"],
    timeLimitMs: 600_000,
  },
};

afterAll(async () => {
  await disposeDrcWorker();
});

describe("runAutorouteOnWorker", () => {
  test(
    "returns what the direct run returns, and keeps the board as it was",
    async () => {
      const copy = structuredClone(small);
      const seen: AutorouteProgress[] = [];
      const result = await runAutorouteOnWorker(small, {
        onProgress: (p) => seen.push(p),
      });
      expect(small).toEqual(copy);
      expect(timeless(result)).toEqual(
        timeless(planRoutes(small.projection, small.request)),
      );
      expect(seen[0]!.phase).toBe("prepare");
      expect(seen.map((p) => p.phase)).toContain("prove");
    },
    TIMEOUT_MS,
  );

  test(
    "a cancel in the middle resolves with legal copper",
    async () => {
      const abort = new AbortController();
      const result = await runAutorouteOnWorker(large, {
        signal: abort.signal,
        onProgress: (p) => {
          if (p.phase === "route") abort.abort();
        },
      });
      expect(result.status).toBe("cancelled");
      expect(result.connections.some((c) => c.status === "unrouted")).toBe(
        true,
      );
      expectClean(large.projection, result);
    },
    TIMEOUT_MS,
  );

  test("a cancel before the start rejects", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(
      runAutorouteOnWorker(small, { signal: abort.signal }),
    ).rejects.toBeInstanceOf(AutorouteCancelledError);
  });

  test(
    "the DRC does not wait for a route that is running",
    async () => {
      const abort = new AbortController();
      let settled = false;
      let started = (): void => {};
      const running = new Promise<void>((resolve) => (started = resolve));
      const routing = runAutorouteOnWorker(large, {
        signal: abort.signal,
        onProgress: () => started(),
      }).finally(() => (settled = true));
      await running;
      const report = await runDrcOnWorker({
        projection: small.projection,
        rawFootprints: null,
      });
      expect(settled).toBe(false);
      expect(report.violations.length).toBe(
        runDrc(small.projection).violations.length,
      );
      abort.abort();
      await routing;
    },
    TIMEOUT_MS,
  );

  test(
    "disposing the DRC client stops this worker too, and a later run respawns",
    async () => {
      let started = (): void => {};
      const running = new Promise<void>((resolve) => (started = resolve));
      const routing = runAutorouteOnWorker(large, {
        onProgress: () => started(),
      });
      const queued = runAutorouteOnWorker(small);
      const outcomes = Promise.allSettled([routing, queued]);
      await running;
      await disposeDrcWorker();
      for (const outcome of await outcomes) {
        expect(outcome.status).toBe("rejected");
        expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(
          AutorouteCancelledError,
        );
      }
      const again = await runAutorouteOnWorker(small);
      expect(again.status).toBe("complete");
      await disposeAutorouteWorker();
    },
    TIMEOUT_MS,
  );
});

describe("the grace after a cancel", () => {
  const GRACE_MS = 200;
  type Answer = OwnedWorkerResponse<object, { value: string }>;

  /** A worker that answers `answers[k]` after `(k + 1) * everyMs`. */
  const ownerOf = (keepResultAfterCancel: boolean, answers: number) => {
    const everyMs = GRACE_MS / 2;
    const listeners = new Map<string, (message: Answer) => void>();
    const state = { terminated: false };
    const say = (message: Answer): void => listeners.get("message")?.(message);
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const owner = new WorkerOwner<
      null,
      null,
      string,
      { runId: string },
      object,
      { value: string }
    >({
      name: "Test worker",
      runIdPrefix: "t",
      cancelGraceMs: GRACE_MS,
      resolveEntry: () => "test",
      spawn: () => {
        timers.push(setTimeout(() => say({ type: "ready" }), 0));
        return {
          postMessage: ({ runId }) => {
            for (let k = 1; k <= answers; k += 1) {
              timers.push(
                setTimeout(() => say({ type: "progress", runId }), k * everyMs),
              );
            }
            timers.push(
              setTimeout(
                () => say({ type: "done", runId, value: "kept" }),
                (answers + 1) * everyMs,
              ),
            );
          },
          on: (event: string, listener: unknown) =>
            listeners.set(event, listener as (message: Answer) => void),
          off: (event: string) => listeners.delete(event),
          terminate: () => {
            state.terminated = true;
            timers.forEach(clearTimeout);
          },
        };
      },
      request: (runId) => ({ runId }),
      progress: () => null,
      result: (message) => message.value,
      cancelled: () => new AutorouteCancelledError(),
      keepResultAfterCancel,
    });
    return { owner, state };
  };

  test("lasts as long as the proof of the result says it is alive", async () => {
    const { owner, state } = ownerOf(true, 7);
    const abort = new AbortController();
    const run = owner.run(null, { signal: abort.signal });
    setTimeout(() => abort.abort(), 20);
    // Four times the grace after the cancel.
    expect(await run).toBe("kept");
    expect(state.terminated).toBe(false);
    await owner.dispose();
  });

  test("is not extended for work that keeps nothing", async () => {
    const { owner, state } = ownerOf(false, 7);
    const abort = new AbortController();
    const run = owner.run(null, { signal: abort.signal });
    setTimeout(() => abort.abort(), 20);
    await expect(run).rejects.toBeInstanceOf(AutorouteCancelledError);
    expect(state.terminated).toBe(true);
    await owner.dispose();
  });

  test("is the caller's own when nobody reads the result, and the next run starts", async () => {
    const { owner, state } = ownerOf(true, 7);
    const abort = new AbortController();
    const start = performance.now();
    const run = owner.run(null, {
      signal: abort.signal,
      discardGraceMs: 10,
    });
    const next = owner.run(null);
    setTimeout(() => abort.abort(), 20);
    await expect(run).rejects.toBeInstanceOf(AutorouteCancelledError);
    expect(performance.now() - start).toBeLessThan(GRACE_MS);
    expect(state.terminated).toBe(true);
    expect(await next).toBe("kept");
    await owner.dispose();
  });
});
