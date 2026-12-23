import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import type { NodeSqliteAssistantStore } from "agentkit/adapters-sqlite-node";
import type { ProposalRecord } from "agentkit/host";
import { createModuleDb } from "../../db/module-db-factory";
import { nativeScope } from "../../../../modules/assistant/backend/agentkit/native-stage";
import { createDesignerStore } from "../../../../modules/designer/backend/store";
import {
  isolatedHttpDomain,
  submit,
  type HttpDomain,
} from "./agentkit-http-domain";
import {
  boundChat,
  deletion,
  placement,
  proposalRequest,
} from "./agentkit-http-scenarios";

const MCP_TOKEN = "m".repeat(64);
const MCP_URL = "http://127.0.0.1:3000/api/modules/assistant/mcp";
const previousToken = process.env.OPENPCB_MCP_TOKEN;
let domain: HttpDomain | undefined;
let sequence = 0;

afterEach(async () => {
  mock.timers.reset();
  await domain?.close();
  if (domain) await rm(domain.directory, { recursive: true, force: true });
  domain = undefined;
  if (previousToken === undefined) delete process.env.OPENPCB_MCP_TOKEN;
  else process.env.OPENPCB_MCP_TOKEN = previousToken;
});

async function mcp(method: string, session?: string, message?: unknown) {
  const response = await domain!.server.fetch(
    new Request(MCP_URL, {
      method,
      headers: {
        host: "127.0.0.1:3000",
        authorization: `Bearer ${MCP_TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session
          ? {
              "mcp-session-id": session,
              "mcp-protocol-version": "2025-06-18",
            }
          : {}),
      },
      ...(message === undefined ? {} : { body: JSON.stringify(message) }),
    }),
  );
  const text = await response.text();
  const body = response.headers.get("content-type")?.includes("event-stream")
    ? text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5)
    : text;
  return {
    status: response.status,
    session: response.headers.get("mcp-session-id"),
    value: (body ? JSON.parse(body) : {}) as {
      result?: { content?: Array<{ text: string }>; isError?: boolean };
      error?: { code: number };
    },
  };
}

function rpc(method: string, params?: unknown, session?: string) {
  return mcp("POST", session, {
    jsonrpc: "2.0",
    ...(method.startsWith("notifications/") ? {} : { id: ++sequence }),
    method,
    ...(params === undefined ? {} : { params }),
  });
}

const CLIENT = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "fixture", version: "1" },
};

async function connect(): Promise<string> {
  const { status, session } = await rpc("initialize", CLIENT);
  assert.equal(status, 200);
  await rpc("notifications/initialized", undefined, session!);
  return session!;
}

async function call(
  session: string,
  name: string,
  args: Record<string, unknown>,
) {
  const reply = await rpc("tools/call", { name, arguments: args }, session);
  const json = reply.value.result?.content
    ?.map((item) => item.text)
    .reverse()
    .find((text) => text.startsWith("{"));
  return {
    ...reply,
    data: JSON.parse(json ?? "{}") as Record<string, unknown>,
  };
}

function removal(designId: string, reference: string) {
  return {
    action_id: `delete_${reference}_${designId}`,
    title: `Delete ${reference}`,
    summary: `Remove ${reference}`,
    entities: [{ entityId: reference, entityKind: "part" }],
  };
}

const DELETE_TOOL = "designer_propose_schematic_deletions";

/** One agent session on a two-part design, with one pending deletion per part. */
async function agentWithPendingDeletions() {
  process.env.OPENPCB_MCP_TOKEN = MCP_TOKEN;
  domain = await isolatedHttpDomain([], false, { preserveDirectory: true });
  domain.service.host.settings.updateSettings({
    mcpEnabled: true,
    mcpAllowWrites: true,
  });
  const design = await domain.designer.createDesign({ name: "Decisions" });
  const session = await connect();
  await call(session, "designer_use_design", { designId: design.id });
  await place(session, design.id, "setup", 2);
  const first = await call(session, DELETE_TOOL, removal(design.id, "C1"));
  const second = await call(session, DELETE_TOOL, removal(design.id, "C2"));
  assert.equal(first.data.status, "pending");
  assert.equal(second.data.status, "pending");
  return {
    session,
    designId: design.id,
    first: String(first.data.proposalId),
    second: String(second.data.proposalId),
  };
}

async function place(
  session: string,
  designId: string,
  key: string,
  quantity = 1,
) {
  const placed = await call(session, "designer_place_components", {
    action_id: `place_${key}_${designId}`,
    components: [{ componentId: domain!.componentId, quantity }],
  });
  assert.equal(placed.data.status, "ok");
}

async function reopen(readOnly = false) {
  const { directory } = domain!;
  await domain!.close();
  domain = await isolatedHttpDomain([], readOnly, {
    existingDirectory: directory,
  });
}

function deleteDesign(designId: string) {
  return createDesignerStore({
    ...domain!.ctx,
    moduleId: "designer",
    db: createModuleDb("designer"),
  }).deleteDesign(designId);
}

async function parts(designId: string): Promise<number> {
  return (await domain!.designer.getSchematicProjection(designId))!.parts
    .length;
}

const stored = async (id: string): Promise<ProposalRecord> =>
  (await domain!.service.host.store.proposals.get(id))!;
const approve = (id: string) => proposalRequest(domain!, id, "approve", {});
const apply = (id: string) =>
  proposalRequest(domain!, id, "apply", { operationId: `native:${id}` });
const allowSession = (id: string) =>
  proposalRequest(domain!, id, "allow-session", {});

async function presentation(id: string) {
  const response = await domain!.request(`/v1/proposals/${id}/presentation`);
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, unknown>;
}

async function undecided(designId?: string) {
  const query = designId ? `?designId=${designId}` : "";
  const response = await domain!.request(`/v1/proposals/pending${query}`);
  assert.equal(response.status, 200);
  return (await response.json()) as Record<
    "proposals" | "grants",
    Array<Record<string, unknown>>
  >;
}
const waiting = async (designId?: string) =>
  (await undecided(designId)).proposals;
const waitingIds = async (designId?: string) =>
  (await waiting(designId)).map((item) => item.id);

type Agent = Awaited<ReturnType<typeof agentWithPendingDeletions>>;
const LOST_AUTHORITY: Record<string, (agent: Agent) => Promise<unknown>> = {
  "after disconnect": async ({ session }) =>
    assert.equal((await mcp("DELETE", session)).status, 200),
  "after idle expiry": async ({ session }) => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() + 31 * 60_000 });
    assert.equal((await rpc("tools/list", undefined, session)).status, 404);
  },
  "with MCP writes off": async () =>
    domain!.service.host.settings.updateSettings({ mcpAllowWrites: false }),
  "with MCP off": async ({ session }) => {
    domain!.service.host.settings.updateSettings({ mcpEnabled: false });
    assert.equal((await rpc("tools/list", undefined, session)).status, 503);
  },
  "after an app restart": () => reopen(),
  "after the session moved to another design": async ({ session }) => {
    const other = await domain!.designer.createDesign({ name: "Elsewhere" });
    const moved = await call(session, "designer_use_design", {
      designId: other.id,
    });
    assert.equal(moved.data.pinnedDesignId, other.id);
  },
};

for (const [state, loseAuthority] of Object.entries(LOST_AUTHORITY)) {
  test(`user rejects and approves an agent's proposals ${state}; no session grant`, async () => {
    const agent = await agentWithPendingDeletions();
    await loseAuthority(agent);

    const shown = await presentation(agent.first);
    assert.equal(shown.status, "pending");
    assert.equal(shown.reason, null);
    assert.equal(shown.baseRevision, 2);
    assert.equal(shown.currentRevision, 2);
    assert.equal(
      (shown.envelope as { designId: string }).designId,
      agent.designId,
    );

    const grant = await allowSession(agent.first);
    assert.equal(grant.status, 400);
    assert.match(await grant.text(), /needs the agent session/);

    const rejected = await proposalRequest(domain!, agent.first, "reject", {
      reason: "Keep C1",
    });
    assert.equal(rejected.status, 200, await rejected.text());
    assert.equal((await presentation(agent.first)).status, "rejected");
    assert.equal((await presentation(agent.first)).reason, "Keep C1");

    const approved = await approve(agent.second);
    assert.equal(approved.status, 200, await approved.text());
    assert.equal(await parts(agent.designId), 2);
    const applied = await apply(agent.second);
    assert.equal(applied.status, 200, await applied.text());
    assert.equal((await stored(agent.second)).status, "applied");
    assert.equal(await parts(agent.designId), 1);
    assert.equal((await apply(agent.second)).status, 200);
    assert.equal(await parts(agent.designId), 1);
  });
}

test("a stale proposal stays refused after disconnect and says why", async () => {
  const { session, designId, first } = await agentWithPendingDeletions();
  await place(session, designId, "later");
  await mcp("DELETE", session);
  const shown = await presentation(first);
  assert.equal(shown.baseRevision, 2);
  assert.equal(shown.currentRevision, 3);
  assert.equal((await approve(first)).status, 200);
  assert.equal((await apply(first)).status, 409);
  assert.equal(await parts(designId), 3);
  const failed = await presentation(first);
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "revision_conflict");
});

test("a proposal for a deleted design can only be rejected", async () => {
  const { session, designId, first } = await agentWithPendingDeletions();
  await mcp("DELETE", session);
  await deleteDesign(designId);
  const refused = await approve(first);
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /no longer exists/);
  assert.equal((await presentation(first)).currentRevision, null);
  assert.equal(
    (await proposalRequest(domain!, first, "reject", {})).status,
    200,
  );
});

test("an approved proposal whose design was deleted settles as failed", async () => {
  const { designId, first } = await agentWithPendingDeletions();
  assert.equal((await approve(first)).status, 200);
  await deleteDesign(designId);
  assert.equal((await apply(first)).status, 200);
  const settled = await presentation(first);
  assert.equal(settled.status, "failed");
  assert.match(String(settled.reason), /Design not found/);
});

test("a read-only backend refuses every decision but still shows the proposal", async () => {
  const { designId, first, second } = await agentWithPendingDeletions();
  assert.equal((await approve(second)).status, 200);
  await reopen(true);
  assert.equal(
    (await proposalRequest(domain!, first, "reject", {})).status,
    403,
  );
  assert.equal((await approve(first)).status, 403);
  assert.equal((await apply(second)).status, 403);
  assert.equal((await allowSession(first)).status, 400);
  assert.equal((await presentation(first)).status, "pending");
  assert.equal((await stored(second)).status, "approved");
  assert.equal(await parts(designId), 2);
});

test("the agent's replay of a user-approved action never executes it", async () => {
  const { session, designId, first } = await agentWithPendingDeletions();
  assert.equal((await approve(first)).status, 200);
  const replay = await call(session, DELETE_TOOL, removal(designId, "C1"));
  assert.equal(replay.value.result?.isError, true);
  assert.equal(replay.data.proposalId, first);
  assert.equal((await stored(first)).status, "approved");
  assert.equal(await parts(designId), 2);

  await mcp("DELETE", session);
  const fresh = await connect();
  await call(fresh, "designer_use_design", { designId });
  const restaged = await call(fresh, DELETE_TOOL, removal(designId, "C1"));
  assert.equal(restaged.data.status, "pending");
  assert.notEqual(restaged.data.proposalId, first);
  assert.equal(await parts(designId), 2);

  assert.equal((await apply(first)).status, 200);
  assert.equal(await parts(designId), 1);
});

test("a policy decision gains nothing from the user's authority", async () => {
  const { session, designId, first, second } =
    await agentWithPendingDeletions();
  const { proposals } = domain!.service.host;
  for (const proposalId of [first, second])
    await proposals.approve({ proposalId, actor: "policy", policyId: "test" });
  await mcp("DELETE", session);
  const refused = await apply(first);
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /Only a proposal the user approved/);
  assert.equal((await stored(first)).status, "approved");
  // The user cannot be made to vouch for it afterwards either.
  assert.equal((await approve(first)).status, 409);
  const outcome = await proposals.apply({
    proposalId: second,
    operationId: `native:${second}`,
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.failedOps[0]?.error, "MCP_ACTOR_DENIED");
  assert.equal(await parts(designId), 2);
});

test("grants stay listed and revocable once their session may no longer write", async () => {
  const { session, designId, first } = await agentWithPendingDeletions();
  assert.equal((await allowSession(first)).status, 201);
  const other = await domain!.designer.createDesign({ name: "Elsewhere" });
  await call(session, "designer_use_design", { designId: other.id });
  const { chatId } = await stored(first);
  const route = `/v1/chats/${chatId}/native-write-allowances`;
  const listed = (await (await domain!.request(route)).json()) as Array<{
    key: string;
  }>;
  assert.equal(listed.length, 1);
  const revoked = await domain!.request(
    `${route}/${encodeURIComponent(listed[0]!.key)}`,
    { method: "DELETE" },
  );
  assert.equal(revoked.status, 204);
  await call(session, "designer_use_design", { designId });
  const next = await call(session, DELETE_TOOL, {
    ...removal(designId, "C1"),
    action_id: `delete_again_${designId}`,
  });
  assert.equal(next.data.status, "pending");
  assert.equal(await parts(designId), 2);
});

test("deleting a chat ends its agent session, grants and proposals", async () => {
  const { session, designId, first, second } =
    await agentWithPendingDeletions();
  assert.equal((await allowSession(first)).status, 201);
  assert.equal((await approve(second)).status, 200);
  const { chatId } = await stored(first);
  const { host, actors } = domain!.service;
  assert.equal(host.policy.list(chatId).length, 1);
  const deleted = await domain!.request(`/v1/chats/${chatId}`, {
    method: "DELETE",
  });
  assert.equal(deleted.status, 204);
  assert.deepEqual(actors.sessions(), []);
  assert.equal(host.policy.list(chatId).length, 0);
  const next = await call(session, "designer_place_components", {
    action_id: `place_after_${designId}`,
    components: [{ componentId: domain!.componentId, quantity: 1 }],
  });
  assert.equal(next.status, 404);
  for (const id of [first, second]) {
    assert.equal((await approve(id)).status, 404);
    assert.equal((await apply(id)).status, 404);
  }
  assert.equal(await parts(designId), 2);

  const fresh = await connect();
  await call(fresh, "designer_use_design", { designId });
  await place(fresh, designId, "reconnected");
  assert.equal(await parts(designId), 3);
});

test("a chat deleted before its session's first request ends that session", async () => {
  const { session, designId } = await agentWithPendingDeletions();
  const { host, actors } = domain!.service;
  const known = new Set(
    (await host.store.conversations.listChats()).map((chat) => chat.id),
  );
  const idle = await connect();
  const chat = (await host.store.conversations.listChats()).find(
    (item) => !known.has(item.id),
  )!;
  assert.equal(
    (await domain!.request(`/v1/chats/${chat.id}`, { method: "DELETE" }))
      .status,
    204,
  );
  assert.equal((await rpc("tools/list", undefined, idle)).status, 404);
  assert.equal((await rpc("resources/list", undefined, idle)).status, 404);
  const refused = await call(idle, "designer_place_components", {
    action_id: `place_idle_${designId}`,
    designId,
    components: [{ componentId: domain!.componentId, quantity: 1 }],
  });
  assert.equal(refused.status, 404);
  assert.equal((await host.store.proposals.listByChat(chat.id)).length, 0);
  assert.equal(await parts(designId), 2);
  // The other session is untouched.
  assert.equal(actors.sessions().length, 1);
  await place(session, designId, "unrelated");
});

test("a chat deleted while its session initializes ends that session", async () => {
  await agentWithPendingDeletions();
  const { actors, mcp: endpoint } = domain!.service;
  const admit = mock.method(actors, "admitSessionChat", (chatId: string) => {
    admit.mock.restore();
    actors.admitSessionChat(chatId);
    void endpoint.closeChat(chatId);
  });
  const opened = await rpc("initialize", CLIENT);
  assert.equal(
    (await rpc("tools/list", undefined, opened.session!)).status,
    404,
  );
  assert.equal(actors.sessions().length, 1);
});

test("an orphan proposal of a deleted chat cannot be approved", async () => {
  const { first } = await agentWithPendingDeletions();
  const { store } = domain!.service.host;
  // A tool call already past its checks can stage after the delete commits.
  await store.conversations.deleteChat((await stored(first)).chatId);
  const refused = await approve(first);
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /was deleted/);
  assert.equal((await stored(first)).status, "pending");
});

test("a restart never applies an approved proposal by itself", async () => {
  const { designId, first, second } = await agentWithPendingDeletions();
  const { store } = domain!.service.host;
  assert.equal((await approve(first)).status, 200);
  assert.equal((await approve(second)).status, 200);
  await store.proposals.transition(second, ["approved"], "applying", {
    operationId: `native:${second}`,
    claimedAt: new Date().toISOString(),
  });
  await reopen();
  assert.equal(await parts(designId), 2);
  assert.equal((await stored(first)).status, "approved");
  // A claim without a domain receipt is settled as failed, never re-run.
  const interrupted = await presentation(second);
  assert.equal(interrupted.status, "failed");
  assert.equal(interrupted.reason, "interrupted");

  const session = await connect();
  await call(session, "designer_use_design", { designId });
  await place(session, designId, "after_boot");
  assert.equal((await apply(first)).status, 409);
  assert.equal(await parts(designId), 3);
});

/** An in-app chat with one pending deletion per part, moved to another design afterwards. */
async function movedChatWithPendingDeletions() {
  const place = placement("in-app-place", 2);
  const removals = ["C1", "C2"].map((reference) => {
    const remove = deletion(`in-app-delete-${reference}`);
    remove.arguments.entities[0]!.entityId = reference;
    return remove;
  });
  domain = await isolatedHttpDomain([
    { calls: [place], newRun: true },
    { content: "Placed" },
    { calls: removals, newRun: true },
    { content: "Pending" },
  ]);
  place.arguments.components.push({
    componentId: domain.componentId,
    quantity: 2,
  });
  const { chatId, designId } = await boundChat(domain);
  place.arguments.action_id = `place_in_app_${designId}`;
  removals[0]!.arguments.action_id = `delete_c1_${designId}`;
  removals[1]!.arguments.action_id = `delete_c2_${designId}`;
  await submit(domain, chatId, "place");
  await submit(domain, chatId, "delete");
  const pending = (
    await domain.service.host.store.proposals.listByChat(chatId)
  ).filter((item) => item.status === "pending");
  assert.equal(pending.length, 2);
  const { contextStore, contextResolver } = domain.service;
  const other = await domain.designer.createDesign({ name: "Elsewhere" });
  contextStore.deleteBinding(
    chatId,
    contextResolver.getPrimaryDesign(chatId)!.id,
  );
  await contextResolver.bindDesign(chatId, other);
  return {
    chatId,
    designId,
    otherId: other.id,
    first: pending[0]!.id,
    second: pending[1]!.id,
  };
}

test("the user decides an in-app proposal after its chat moved to another design", async () => {
  const { chatId, designId, otherId, first, second } =
    await movedChatWithPendingDeletions();
  // Its card already shows in the chat that staged it.
  assert.deepEqual(await waiting(), []);
  assert.equal((await allowSession(first)).status, 400);
  assert.equal((await approve(first)).status, 200);
  assert.equal((await approve(second)).status, 200);
  assert.equal((await apply(first)).status, 200);
  assert.equal((await stored(first)).status, "applied");
  assert.equal(await parts(designId), 1);
  assert.equal((await apply(first)).status, 200);
  // The first apply moved the revision on.
  assert.equal((await apply(second)).status, 409);
  assert.equal((await stored(second)).reason, "revision_conflict");
  assert.equal(await parts(designId), 1);
  assert.equal(await parts(otherId), 0);
  assert.equal(
    domain!.service.contextResolver.getPrimaryDesign(chatId)?.refId,
    otherId,
  );
});

test("a moved in-app chat still needs the proposal's design and a user decision", async () => {
  const { designId, first, second } = await movedChatWithPendingDeletions();
  await domain!.service.host.proposals.approve({
    proposalId: first,
    actor: "policy",
    policyId: "test",
  });
  assert.equal((await apply(first)).status, 403);
  assert.equal((await stored(first)).status, "approved");
  await deleteDesign(designId);
  const refused = await approve(second);
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /no longer exists/);
  assert.equal(
    (await proposalRequest(domain!, second, "reject", {})).status,
    200,
  );
});

test("an in-app proposal cannot reach a design its chat did not work on", async () => {
  const remove = deletion("foreign-delete");
  domain = await isolatedHttpDomain([
    { calls: [remove], newRun: true },
    { content: "Refused" },
  ]);
  const { chatId, designId } = await boundChat(domain);
  const { proposals, store } = domain.service.host;
  const victim = await domain.designer.createDesign({ name: "Victim" });
  Object.assign(remove.arguments, {
    action_id: `delete_c1_${victim.id}`,
    designId: victim.id,
  });
  await submit(domain, chatId, "foreign");
  assert.deepEqual(await store.proposals.listByChat(chatId), []);

  // An envelope that names another design than its scope cannot be approved.
  const operations = [{ type: "place_part", componentId: domain.componentId }];
  const { id } = await proposals.stage({
    chatId,
    scopeKey: nativeScope("desktop", designId, chatId),
    actionId: "retargeted",
    toolName: "designer_propose_schematic_edits",
    kind: "designer_schematic_edits",
    risk: "medium",
    operations,
    envelope: {
      designId: victim.id,
      operations,
      nativeIdentity: {
        actorScope: "desktop",
        argumentFingerprint: "fixture",
        expectedUnits: 1,
      },
    },
  });
  assert.equal((await approve(id)).status, 403);
  assert.equal((await stored(id)).status, "pending");
  assert.equal(await parts(victim.id), 0);
});

test("pending agent proposals are listed for the user, per design, after the session is gone", async () => {
  const { session, designId, first, second } =
    await agentWithPendingDeletions();
  const other = await domain!.designer.createDesign({ name: "Other" });
  await call(session, "designer_use_design", { designId: other.id });
  await place(session, other.id, "other");
  const staged = await call(session, DELETE_TOOL, removal(other.id, "C1"));
  const third = String(staged.data.proposalId);
  await mcp("DELETE", session);

  assert.deepEqual(await waitingIds(), [first, second, third]);
  assert.deepEqual(await waitingIds(other.id), [third]);
  assert.deepEqual(await waitingIds("missing"), []);
  const [item] = await waiting(designId);
  const { envelope, outcome, ...shown } = item!;
  assert.deepEqual(
    { ...(await presentation(first)), ...shown, envelope, outcome },
    item,
  );
  const { chatId, createdAt } = await stored(first);
  const chat = (await domain!.service.host.store.conversations.getChat(chatId))!;
  assert.equal(shown.status, "pending");
  assert.equal(shown.risk, "destructive");
  assert.equal(shown.chatId, chatId);
  assert.equal(shown.createdAt, createdAt);
  assert.equal(shown.source, chat.title);
  assert.equal(shown.designName, "Decisions");
  assert.equal(shown.baseRevision, 2);
  assert.equal(shown.currentRevision, 2);
  assert.equal((envelope as { title: string }).title, "Delete C1");

  assert.equal(
    (await proposalRequest(domain!, second, "reject", {})).status,
    200,
  );
  assert.deepEqual(await waitingIds(designId), [first]);
  const unknown = await domain!.request("/v1/proposals/pending?status=applied");
  assert.equal(unknown.status, 400);
});

test("an approved proposal stays listed until it is applied or can no longer be", async () => {
  const { designId, first, second } =
    await agentWithPendingDeletions();
  assert.equal((await approve(first)).status, 200);
  assert.equal((await approve(second)).status, 200);
  assert.deepEqual(
    (await waiting(designId)).map((item) => item.status),
    ["approved", "approved"],
  );
  assert.equal((await apply(first)).status, 200);
  const [left, ...others] = await waiting(designId);
  assert.deepEqual(others, []);
  assert.equal(left!.id, second);
  assert.notEqual(left!.baseRevision, left!.currentRevision);
  // Applying it settles the approval without touching the design.
  assert.equal((await apply(second)).status, 409);
  assert.equal((await stored(second)).status, "failed");
  assert.deepEqual(await waitingIds(designId), []);
  assert.equal(await parts(designId), 1);
});

test("the listed operation names what the design loses, whatever the agent calls it", async () => {
  const { session, designId } = await agentWithPendingDeletions();
  await call(session, DELETE_TOOL, {
    ...removal(designId, "C1"),
    action_id: `delete_mislabelled_${designId}`,
    entities: [
      { entityId: "C2", entityKind: "part", reason: "C1 is unused" },
      { entityId: "C2", entityKind: "part" },
    ],
  });
  const { envelope } = (await waiting(designId)).at(-1)! as {
    envelope: { operations: Array<{ title: string; summary: string }> };
  };
  const { symbol } = (await domain!.designer.getSchematicProjection(
    designId,
  ))!.parts.find((part) => part.reference === "C2")!;
  const [explained, unexplained] = envelope.operations;
  assert.equal(explained!.title, `Delete part C2 (${symbol.name})`);
  assert.equal(explained!.summary, "Agent's reason: C1 is unused");
  assert.equal(unexplained!.title, explained!.title);
  assert.equal(unexplained!.summary, "The agent gave no reason.");
});

test("active session allowances are listed with the proposals until their session ends", async () => {
  const { session, designId, first } = await agentWithPendingDeletions();
  assert.deepEqual((await undecided()).grants, []);
  assert.equal((await allowSession(first)).status, 201);
  const [grant, ...others] = (await undecided(designId)).grants;
  assert.deepEqual(others, []);
  const { chatId, scopeKey, toolName, kind } = await stored(first);
  assert.equal(grant!.chatId, chatId);
  assert.equal(grant!.scopeKey, scopeKey);
  assert.equal(grant!.toolName, toolName);
  assert.equal(grant!.proposalKind, kind);
  assert.equal(grant!.designId, designId);
  assert.equal(
    grant!.source,
    (await domain!.service.host.store.conversations.getChat(chatId))!.title,
  );
  assert.equal((await undecided()).grants.length, 1);
  assert.deepEqual((await undecided("other")).grants, []);
  await mcp("DELETE", session);
  assert.deepEqual((await undecided()).grants, []);
});

test("listing reads each design's head once and never its projection", async () => {
  const { designId } = await agentWithPendingDeletions();
  const getDesign = mock.method(domain!.designer, "getDesign");
  const getDesignHead = mock.method(domain!.designer, "getDesignHead");
  assert.equal((await waiting(designId)).length, 2);
  assert.equal(getDesign.mock.callCount(), 0);
  assert.equal(getDesignHead.mock.callCount(), 1);
});

test("one unreadable proposal does not hide the others", async () => {
  const { designId, first, second } = await agentWithPendingDeletions();
  const { database } = domain!.service.host.store as NodeSqliteAssistantStore;
  const damage = (envelope: string) =>
    database.run("UPDATE proposals SET envelope = $envelope WHERE id = $id", {
      $envelope: envelope,
      $id: first,
    });
  damage("{");
  assert.deepEqual(await waitingIds(designId), [second]);
  assert.deepEqual(await waitingIds(), [second]);

  damage("{}");
  const [unreadable, healthy] = await waiting(designId);
  assert.equal(healthy!.id, second);
  assert.equal(healthy!.unreadable, undefined);
  assert.equal(unreadable!.id, first);
  assert.equal(unreadable!.unreadable, true);
  assert.equal(unreadable!.toolName, DELETE_TOOL);
  assert.equal((await approve(first)).status, 403);
  assert.equal(
    (await proposalRequest(domain!, first, "reject", {})).status,
    200,
  );
  assert.deepEqual(await waitingIds(), [second]);
});

test("proposals whose design or chat is gone stay listed so the user can reject them", async () => {
  const { designId, first, second } = await agentWithPendingDeletions();
  await deleteDesign(designId);
  assert.deepEqual(await waitingIds(), [first, second]);
  const [gone] = await waiting();
  assert.equal(gone!.currentRevision, null);
  assert.equal(gone!.designName, null);
  const { store } = domain!.service.host;
  await store.conversations.deleteChat((await stored(first)).chatId);
  for (const item of await waiting()) assert.equal(item.source, null);
});
