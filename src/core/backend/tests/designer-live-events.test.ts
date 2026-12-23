import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { DesignerSDK } from "../../../sdks";
import type { DesignerDispatchResult } from "../../../sdks/designer";
import {
  DesignEventBus,
  designEventsFor,
  designEventStream,
  type DesignEvent,
} from "../../../modules/designer/backend/design-events";
import { definition as designerModule } from "../../../modules/designer/backend";
import { resetCaptureRuntimeForTesting } from "../../../modules/designer/backend/capture";
import type { CoreBackendModuleContext } from "../../contracts/modules/backend-module";
import {
  getSharedDb,
  getSharedSqlite,
  resetSharedSqliteForTesting,
} from "../db/sqlite-client";
import { receiptIdentity } from "./designer-operation-receipts-harness";
import {
  bootDesignerRuntime,
  envelope,
  postCommand,
  TEST_SESSION,
  type TestServer,
} from "./helpers/designer-runtime";

const previousPath = process.env.OPENPCB_DB_PATH;
const previousCapture = process.env.OPENPCB_FEATURE_DATASET_CAPTURE;
const BASE = "http://localhost/api/modules/designer";
const label = (text: string, x = 0) => ({
  type: "upsert_label" as const,
  text,
  positionNm: { x, y: 0 },
});

let sdk: DesignerSDK;
let server: TestServer;
let bus: DesignEventBus;
let events: DesignEvent[];

beforeEach(async () => {
  process.env.OPENPCB_FEATURE_DATASET_CAPTURE = "0";
  ({ sdk, server } = await bootDesignerRuntime("designer-live-events"));
  bus = designEventsFor(getSharedDb());
  events = [];
  bus.subscribe((event) => events.push(event));
});

afterEach(() => {
  const file = process.env.OPENPCB_DB_PATH!;
  resetCaptureRuntimeForTesting();
  resetSharedSqliteForTesting();
  if (previousPath === undefined) delete process.env.OPENPCB_DB_PATH;
  else process.env.OPENPCB_DB_PATH = previousPath;
  if (previousCapture === undefined)
    delete process.env.OPENPCB_FEATURE_DATASET_CAPTURE;
  else process.env.OPENPCB_FEATURE_DATASET_CAPTURE = previousCapture;
  for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
});

function request(method: string, path: string, body?: unknown): Promise<Response> {
  return server.fetch(
    new Request(`${BASE}${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    }),
  );
}

async function newDesign(): Promise<string> {
  const { id } = await sdk.createDesign({ name: "Live" });
  events.length = 0;
  return id;
}

describe("design events: one per committed change", () => {
  test("HTTP and SDK commands each publish ids only, after commit", async () => {
    const id = await newDesign();
    const headAtPublish: Array<{ revision: number; inTransaction: boolean }> = [];
    bus.subscribe(() => {
      const row = getSharedSqlite()
        .query<{ revision: number }>("select revision from designer_design_heads where id = ?")
        .get(id);
      headAtPublish.push({
        revision: row!.revision,
        inTransaction: (
          getSharedSqlite() as unknown as { inTransaction: boolean }
        ).inTransaction,
      });
    });

    expect((await postCommand(server, id, envelope(id, 0, label("A")))).status).toBe(200);
    expect((await sdk.dispatchCommand(id, envelope(id, 1, label("B", 5_000_000)))).ok).toBe(true);

    expect(events).toEqual([
      { type: "design.changed", designId: id, revision: 1 },
      { type: "design.changed", designId: id, revision: 2 },
    ]);
    expect(headAtPublish).toEqual([
      { revision: 1, inTransaction: false },
      { revision: 2, inTransaction: false },
    ]);
  });

  test("an atomic batch publishes once", async () => {
    const id = await newDesign();
    const result = await sdk.dispatchCommand(
      id,
      envelope(id, 0, {
        type: "batch_commands",
        commands: [label("A"), label("B", 5_000_000), label("C", 10_000_000)],
      }),
    );
    expect(result.ok).toBe(true);
    expect(events).toEqual([{ type: "design.changed", designId: id, revision: 1 }]);
  });

  test("a failed command and an idempotent replay publish nothing", async () => {
    const id = await newDesign();
    const command = envelope(id, 0, label("A"));
    await sdk.dispatchCommand(id, command);
    events.length = 0;

    expect((await sdk.dispatchCommand(id, command)).ok).toBe(true);
    const replayed = (await (await postCommand(server, id, command)).json()) as {
      data: { result: DesignerDispatchResult };
    };
    expect(replayed.data.result.ok).toBe(true);
    expect((await sdk.dispatchCommand(id, envelope(id, 0, label("stale")))).ok).toBe(false);
    expect((await sdk.dispatchCommand("missing", envelope("missing", 0, label("x")))).ok).toBe(false);
    expect(
      (await sdk.dispatchCommand(id, envelope(id, 1, { type: "move_part", partId: "none", positionNm: { x: 0, y: 0 } }))).ok,
    ).toBe(false);
    expect(events).toEqual([]);
  });

  test("operations publish once and stay silent on replay", async () => {
    const id = await newDesign();
    const operation = envelope(id, 0, label("A"));
    const identity = receiptIdentity(operation);
    expect((await sdk.dispatchOperation(id, operation, identity)).ok).toBe(true);
    expect((await sdk.dispatchOperation(id, operation, identity)).ok).toBe(true);
    expect(events).toEqual([{ type: "design.changed", designId: id, revision: 1 }]);

    events.length = 0;
    const create = { ...identity, designId: "op-design", actionId: "create-1", expectedRevision: null };
    expect((await sdk.createDesignOperation({ name: "Op" }, create)).ok).toBe(true);
    expect((await sdk.createDesignOperation({ name: "Op" }, create)).ok).toBe(true);
    expect((await sdk.createDesignOperation({ name: "Other" }, create)).ok).toBe(false);
    expect(events).toEqual([{ type: "design.created", designId: "op-design", revision: 0 }]);
  });

  test("create, rename, undo, redo and delete each publish once", async () => {
    const created = (await (await request("POST", "/designs", { name: "N" })).json()) as {
      data: { design: { id: string } };
    };
    const id = created.data.design.id;
    await sdk.updateDesign(id, { name: "Renamed" });
    await sdk.dispatchCommand(id, envelope(id, 0, label("A")));
    await sdk.undo(id, TEST_SESSION);
    await sdk.undo(id, TEST_SESSION);
    const redo = await request("POST", `/designs/${id}/history/redo`, { sessionId: TEST_SESSION, expectedRevision: 2 });
    expect(redo.status).toBe(200);
    await sdk.redo(id, TEST_SESSION);
    await request("DELETE", `/designs/${id}`);
    await request("DELETE", `/designs/${id}`);

    expect(await sdk.updateDesign(id, { name: "Gone" })).toBeNull();
    expect(events).toEqual([
      { type: "design.created", designId: id, revision: 0 },
      { type: "design.renamed", designId: id, revision: 0 },
      { type: "design.changed", designId: id, revision: 1 },
      { type: "design.changed", designId: id, revision: 2 },
      { type: "design.changed", designId: id, revision: 3 },
      { type: "design.deleted", designId: id, revision: null },
    ]);
  });

  test("a throwing listener neither fails the write nor starves the others", async () => {
    const id = await newDesign();
    const later: DesignEvent[] = [];
    bus.subscribe(() => {
      throw new Error("listener");
    });
    bus.subscribe((event) => later.push(event));
    expect(await sdk.dispatchCommand(id, envelope(id, 0, label("A")))).toMatchObject({
      ok: true,
      revision: 1,
    });
    expect((await sdk.getSchematicProjection(id))?.labels).toHaveLength(1);
    expect(later).toHaveLength(1);
  });
});

describe("GET /events", () => {
  const decoder = new TextDecoder();

  test("streams changes from both stores and unsubscribes on disconnect", async () => {
    const id = await newDesign();
    const before = bus.subscriberCount;
    const abort = new AbortController();
    const response = await server.fetch(new Request(`${BASE}/events`, { signal: abort.signal }));
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(bus.subscriberCount).toBe(before + 1);
    const reader = response.body!.getReader();
    expect(decoder.decode((await reader.read()).value)).toBe(": connected\n\n");

    await sdk.dispatchCommand(id, envelope(id, 0, label("A")));
    await postCommand(server, id, envelope(id, 1, label("B", 5_000_000)));
    for (const revision of [1, 2])
      expect(decoder.decode((await reader.read()).value)).toBe(
        `data: ${JSON.stringify({ type: "design.changed", designId: id, revision })}\n\n`,
      );

    abort.abort();
    expect(bus.subscriberCount).toBe(before);
    expect((await reader.read()).done).toBe(true);
  });

  test("a cancelled body and an already aborted request leave no subscriber", async () => {
    const own = new DesignEventBus();
    const response = designEventStream(own, new AbortController().signal);
    expect(own.subscriberCount).toBe(1);
    await response.body!.cancel();
    expect(own.subscriberCount).toBe(0);
    designEventStream(own, AbortSignal.abort());
    expect(own.subscriberCount).toBe(0);
  });

  test("sends heartbeats", async () => {
    const own = new DesignEventBus();
    const reader = designEventStream(own, new AbortController().signal, { heartbeatMs: 5 })
      .body!.getReader();
    await reader.read();
    expect(decoder.decode((await reader.read()).value)).toBe(": heartbeat\n\n");
    await reader.cancel();
    expect(own.subscriberCount).toBe(0);
  });

  test("ends the stream of a client that stops reading instead of buffering for it", async () => {
    const own = new DesignEventBus();
    const response = designEventStream(own, new AbortController().signal, { maxBufferedFrames: 4 });
    for (let revision = 1; revision <= 50; revision += 1)
      own.publish({ type: "design.changed", designId: "d", revision });
    expect(own.subscriberCount).toBe(0);
    expect((await response.text()).split("\n\n").filter(Boolean)).toHaveLength(4);
  });

  test("module deactivation ends open streams", async () => {
    const response = await server.fetch(new Request(`${BASE}/events`));
    await designerModule.onDeactivate!({ db: { db: getSharedDb() } } as unknown as CoreBackendModuleContext);
    expect(bus.subscriberCount).toBe(0);
    expect(await response.text()).toBe(": connected\n\n");
  });
});
