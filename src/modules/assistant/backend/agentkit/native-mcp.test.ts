import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteAssistantStore } from "agentkit/adapters-sqlite";
import type { AiToolResult } from "agentkit/contracts";
import * as McpFramework from "agentkit/mcp-server";
import { ProposalService, LeaseLostError, SessionWritePolicy, defaultClock, defaultIds, type ProposalApplier } from "agentkit/host";
import { isolatedDomain, UI_SESSION, type ParityDomain } from "../../../../core/backend/tests/fixtures/assistant-parity/domain";
import { createNativeMcpEndpoint } from "./native-mcp";
import { createNativeMcpProposalApplier } from "./native-mcp-applier";
import { NativeMcpActors, type NativeMcpSettings } from "./native-mcp-actors";
import { nativeIdentity } from "./native-identity";
import { mcpToolResult } from "./native-mcp-result";
import { unknownArgument } from "./native-mcp-tools";
import { allowNativeSession } from "./native-session-grants";
import * as ProviderClients from "./providers";
import { committedChange, type ProposalPresentation } from "../../frontend/agentkit-projections";
import { setActiveDesignId } from "../../../designer/backend/active-design";
import { createDesignerStore } from "../../../designer/backend/store";
import { NotFoundError } from "../../../../core/contracts/errors";
import { createModuleDb } from "../../../../core/backend/db/module-db-factory";
import { importOpclib } from "../../../library/backend/sync/opclib-importer";
import { readOpclibFromPath } from "../../../library/backend/sync/opclib-reader";

const TOKEN = "native-mcp-test-token";
let domain: ParityDomain;
let store: SqliteAssistantStore;
let proposals: ProposalService;
let policy: SessionWritePolicy;
let applier: ProposalApplier;
let actors: NativeMcpActors;
let endpoint: ReturnType<typeof createNativeMcpEndpoint>;
let server: ReturnType<typeof Bun.serve>;
let url: string;
let settings: NativeMcpSettings;
let designId: string;
let sequence = 0;
let restoreInference: (() => void) | undefined;

beforeEach(async () => {
  domain = await isolatedDomain();
  store = new SqliteAssistantStore(`${domain.dbPath}.mcp-agentkit`);
  await domain.contextResolver.connectChats(store);
  settings = { mcpEnabled: true, mcpAllowWrites: true };
  actors = new NativeMcpActors(() => settings);
  policy = new SessionWritePolicy();
  applier = createNativeMcpProposalApplier({ context: domain.ctx, store, actors, contextResolver: domain.contextResolver });
  proposals = new ProposalService({ store, applier, policy, clock: defaultClock, ids: defaultIds });
  endpoint = createNativeMcpEndpoint({ context: domain.ctx, host: { store, proposals, policy }, actors,
    contextStore: domain.contextStore, contextResolver: domain.contextResolver, getSettings: () => settings, getToken: () => TOKEN });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => endpoint.fetch(request) });
  url = `http://127.0.0.1:${server.port}/mcp`;
  designId = (await domain.designer.createDesign({ name: "MCP real domain" })).id;
});
afterEach(async () => {
  restoreInference?.();
  restoreInference = undefined;
  setActiveDesignId(null);
  await endpoint?.close(); server?.stop(true); store?.close(); await domain?.close(); });

async function rpc(method: string, params?: unknown, sessionId?: string, headers: Record<string, string> = {}) {
  const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`,
    "content-type": "application/json", accept: "application/json, text/event-stream", "x-openpcb-mcp-client": "Same display name",
    ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" } : {}), ...headers },
  body: JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method, ...(params === undefined ? {} : { params }) }) });
  const text = await response.text();
  const body = response.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim() : text;
  return { response, value: body ? JSON.parse(body) as Record<string, unknown> : {} };
}

async function initialize(): Promise<string> {
  const initialized = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {},
    clientInfo: { name: "Same display name", version: "1.0.0" } });
  expect(initialized.response.status).toBe(200);
  const id = initialized.response.headers.get("mcp-session-id");
  if (!id) throw new Error("Session ID missing");
  await fetch(url, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
    accept: "application/json, text/event-stream", "mcp-session-id": id, "mcp-protocol-version": "2025-06-18" },
  body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  return id;
}

async function call(sessionId: string, name: string, args: Record<string, unknown> = {}) {
  const result = await rpc("tools/call", { name, arguments: args }, sessionId);
  const data = result.value.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
  const json = data?.content?.map((item) => item.text).findLast((text) => text?.startsWith("{"));
  return { ...result, isError: data?.isError, data: json ? JSON.parse(json) as Record<string, unknown> : {} };
}

function placement(actionId: string, quantity = 2) {
  return { action_id: `place_${actionId}_${designId}`, components: [{ componentId: domain.componentId, quantity }] };
}

async function snapshot(target = designId) {
  const result = await domain.designer.getSchematicProjection(target);
  if (!result) throw new Error("Missing real projection");
  return result;
}

async function disconnect(sessionId: string) {
  return fetch(url, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}`, "mcp-session-id": sessionId,
    "mcp-protocol-version": "2025-06-18" } });
}

/** Selects a ChatGPT-like remote provider app-wide, then records any provider construction or off-host request. */
async function watchInference() {
  await domain.providers.updateProvider("openai", { enabled: true, apiKey: "sk-chatgpt-canary-0123456789abcdef", defaultModel: "gpt-5" });
  domain.settings.updateSettings({ defaultProviderId: "openai" });
  expect(domain.settings.getSettings().defaultProviderId).toBe("openai");
  const providerReads = spyOn(domain.providers, "getProvider");
  const clients = spyOn(ProviderClients, "buildAgentKitProviderClient");
  const original = globalThis.fetch;
  const outbound: string[] = [];
  const network = spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = input instanceof Request ? input.url : String(input);
    if (!target.startsWith(`http://127.0.0.1:${server.port}/`)) outbound.push(target);
    return original(input, init);
  });
  restoreInference = () => { providerReads.mockRestore(); clients.mockRestore(); network.mockRestore(); };
  return {
    assertNone() {
      expect(providerReads).toHaveBeenCalledTimes(0);
      expect(clients).toHaveBeenCalledTimes(0);
      expect(outbound).toEqual([]);
    },
  };
}

async function deleteDesign(target: string) {
  await createDesignerStore({ ...domain.ctx, moduleId: "designer", db: createModuleDb("designer") }).deleteDesign(target);
}

const BUILD_SKILL = new URL("../../../../../electron/resources/claude-plugin/openpcb/skills/build-circuit/SKILL.md", import.meta.url);

describe("canonical AgentKit MCP embedded over real OpenPCB domain", () => {
  test("a field that a tool does not have is refused by name, at every depth, instead of being ignored", () => {
    const schemaOf = (name: string) => domain.registry.listDefinitions().find((tool) => tool.name === name)!.inputSchema;
    const edits = schemaOf("designer_propose_schematic_edits");
    const part = { componentId: "c1", properties: { mpn: "any key is fine here" } };
    expect(unknownArgument(edits, { title: "t", summary: "s", parts: [part] })).toBeNull();
    expect(unknownArgument(edits, { title: "t", operations: [] })).toStartWith('There is no field "operations". The fields are: ');
    expect(unknownArgument(edits, { parts: [part, { ...part, footprint: "0603" }] })).toStartWith('There is no field "footprint" in parts[1]. The fields are: ');
    expect(unknownArgument(edits, { constructor: 1 })).toContain('"constructor"');
    expect(unknownArgument(edits, undefined)).toBeNull();
  });

  test("56 exact tools, original resources and prompts; no provider, task or inference surface", async () => {
    const inference = await watchInference();
    const session = await initialize();
    const catalog = await rpc("tools/list", undefined, session);
    const entries = (catalog.value.result as { tools: Array<{ name: string; inputSchema: unknown }> }).tools;
    expect(entries).toHaveLength(56);
    for (const native of domain.registry.listDefinitions()) {
      expect(entries.find((item) => item.name === native.name)?.inputSchema).toEqual(native.inputSchema);
    }
    expect(entries.some((item) => /provider|secret|inference|chat|task/.test(item.name))).toBe(false);
    const designs = await call(session, "designer_list_designs");
    expect(designs.isError).not.toBe(true);
    const resources = await rpc("resources/list", undefined, session);
    expect((resources.value.result as { resources: unknown[] }).resources).toHaveLength(5);
    const resource = await rpc("resources/read", { uri: `openpcb://design/${designId}/schematic` }, session);
    const contents = (resource.value.result as { contents: Array<{ text: string }> }).contents;
    expect(JSON.parse(contents[0]!.text).revision).toBe(0);
    const promptCatalog = await rpc("prompts/list", undefined, session);
    const prompts = (promptCatalog.value.result as { prompts: Array<{ name: string }> }).prompts;
    expect(prompts).toHaveLength(5);
    const bodies: string[] = [];
    for (const { name } of prompts) {
      const prompt = await rpc("prompts/get", { name, arguments: name === "openpcb-build-circuit" ? { spec: "5V capacitor" } : {} }, session);
      bodies.push(JSON.stringify(prompt.value.result));
    }
    expect(bodies.join()).toContain("Build this circuit in OpenPCB: 5V capacitor");
    const named = bodies.flatMap((body) => body.match(/\b(?:designer|library|compile|assistant|pcb|schematic)_\w+/g) ?? []);
    expect(named.length).toBeGreaterThan(20);
    expect(named.filter((name) => !entries.some((item) => item.name === name))).toEqual([]);
    inference.assertNone();
    for (const chat of await store.conversations.listChats()) expect(await store.tasks.listByScope(chat.id)).toHaveLength(0);
  });

  test("pin, real two-part edit, IDs, receipt replay, undo and explicitly approved delete exactly once", async () => {
    const inference = await watchInference();
    const session = await initialize();
    expect((await call(session, "designer_use_design", { designId })).data).toEqual({ ok: true, status: "ok",
      summary: `Session pinned to design '${designId}'.`, warnings: [], truncated: false, pinnedDesignId: designId });
    const placed = await call(session, "designer_place_components", placement("mcp_place"));
    expect(placed.isError).not.toBe(true);
    expect(placed.data).toMatchObject({ status: "ok", appliedCount: 2, designId });
    const original = await snapshot();
    expect(original.parts).toHaveLength(2);
    expect(original.revision).toBe(2);
    const returned = (placed.data.results as Array<{ createdEntityId: string }>).map((item) => item.createdEntityId).sort();
    expect(returned).toEqual(original.parts.map((part) => part.id).sort());
    const repeat = await call(session, "designer_place_components", placement("mcp_place"));
    expect(repeat.data).toMatchObject({ status: "already_applied", appliedCount: 2 });
    expect((await snapshot()).revision).toBe(2);
    const deletion = await call(session, "designer_propose_schematic_deletions", { action_id: `delete_mcp_${designId}`, title: "Delete C1",
      summary: "Remove C1", entities: [{ entityId: "C1", entityKind: "part" }] });
    expect(deletion.data).toMatchObject({ status: "pending", appliedCount: 0 });
    const proposalId = String(deletion.data.proposalId);
    const proposal = (await store.proposals.get(proposalId))!;
    expect(proposal.risk).toBe("destructive");
    expect(actors.canApprove(proposal)).toBe(true);
    await proposals.approve({ proposalId, actor: "user", decidedBy: "desktop" });
    const outcome = await proposals.apply({ proposalId, operationId: `native:${proposalId}`, authorize: (item) => actors.canApprove(item) });
    expect(outcome).toMatchObject({ status: "applied", appliedOps: 1 });
    const receipt = await call(session, "assistant_get_proposal", { proposalId });
    expect(receipt.data.current_connectivity).toMatchObject({ design_revision: 3, total: 0, findings: [] });
    expect((await snapshot()).parts).toHaveLength(1);
    expect(await proposals.apply({ proposalId, operationId: `native:${proposalId}` })).toEqual(outcome);
    expect((await snapshot()).revision).toBe(3);
    const actor = nativeIdentity(proposal).actorScope;
    expect(await domain.designer.listOperationReceipts(actor, `native:${proposalId}`)).toHaveLength(1);
    await domain.designer.undo(designId, UI_SESSION);
    expect((await snapshot()).parts).toHaveLength(2);
    expect((await disconnect(session)).status).toBe(200);
    expect(await applier.getOutcome(`native:${proposalId}`)).toEqual(outcome);
    inference.assertNone();
  });

  test("the build-circuit skill for Claude Code works as written, within the limit it states", async () => {
    const skill = readFileSync(BUILD_SKILL, "utf8");
    const maxParts = Number(/at most (\d+) parts/.exec(skill)![1]);
    const session = await initialize();
    const created = await call(session, "designer_create_design", { name: "Skill", action_id: /`(create_\w+)`/.exec(skill)![1] });
    const target = String(created.data.designId);
    await call(session, "designer_use_design", { designId: target });
    const place = (key: string, count: number) => call(session, "designer_propose_schematic_edits", { action_id: `place_${key}_${target}`,
      title: "Parts", summary: "Parts", parts: Array.from({ length: count }, () => ({ componentId: domain.componentId, value: "1k" })) });

    const placed = await place("all", maxParts);
    expect(placed.data.status).toBe("ok");
    const { parts } = await snapshot(target);
    expect(parts).toHaveLength(maxParts);
    expect((placed.data.results as Array<{ ref: string }>).map((item) => item.ref)).toEqual(parts.map((part) => part.reference));
    // The example names J1, R1 and D1; the parts here have references of their own.
    const own: Record<string, string> = Object.fromEntries(["J1", "R1", "D1"].map((name, index) => [name, parts[index]!.reference]));
    const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(skill)![1]!) as { nets: Array<{ net: string; pins: string[] }> };
    const nets = example.nets.map(({ net, pins }) => ({ net, pins: pins.map((pin) => pin.replace(/^\w+/, (name) => own[name]!)).sort() }));
    const wired = await call(session, "schematic_connect", { action_id: `connect_all_${target}`, nets });
    expect(wired.data.status).toBe("applied");
    expect((wired.data.nets as Array<{ net: string; pins: string[] }>).map(({ net, pins }) => ({ net, pins }))).toEqual(expect.arrayContaining(nets));
    const erc = await call(session, "designer_run_erc");
    expect((erc.data.violations as Array<{ rule: string }>).map((item) => item.rule).filter((code) => /PORT|LABEL/.test(code))).toEqual([]);

    // One more than the skill allows changes nothing.
    expect((await place("over", maxParts + 1)).data)
      .toMatchObject({ status: "error", errorMessage: expect.stringContaining("Nothing was changed. Send everything again in smaller calls.") });
    expect((await snapshot(target)).parts).toHaveLength(maxParts);
  });

  test("a 555 circuit built the way the build-circuit skill says has exactly the intended nets", async () => {
    const folder = fileURLToPath(new URL("../../../../../resources/core-library", import.meta.url));
    const library = await readOpclibFromPath(join(folder, readdirSync(folder).find((name) => name.endsWith(".opclib"))!));
    await importOpclib({ ...domain.ctx, moduleId: "library", db: createModuleDb("library") }, library, { installOrigin: "bundled" });
    const [timer, header, resistor, led, capacitor] = ["ic.ne555-soic-8", "connector.pin-header-1x02-2-54mm",
      "passive.resistor", "opto.led", "passive.capacitor"].map((id) => `openpcb.core.${id}`);
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const placed = await call(session, "designer_propose_schematic_edits", { action_id: `place_555_${designId}`, title: "Parts", summary: "Parts",
      parts: [timer, header, resistor, resistor, resistor, led, capacitor, capacitor, capacitor].map((componentId) => ({ componentId })) });
    expect(placed.data.status).toBe("ok");
    const nets: Record<string, string[]> = {
      "+5V": ["J1.1", "U1.8", "U1.4", "R1.1", "C3.1"], GND: ["J1.2", "U1.1", "C1.2", "C2.2", "D1.1", "C3.2"],
      DIS: ["R1.2", "U1.7", "R2.1"], THR: ["R2.2", "U1.6", "U1.2", "C1.1"], CV: ["U1.5", "C2.1"], OUT: ["U1.3", "R3.1"], LED_A: ["R3.2", "D1.2"],
    };
    const wired = await call(session, "schematic_connect", { action_id: `connect_555_${designId}`, nets: Object.entries(nets).map(([net, pins]) => ({ net, pins })) });
    expect(wired.data).toMatchObject({ status: "applied", overlaps: 0 });
    const { parts, nets: built } = await snapshot();
    const names = new Map(parts.flatMap((part) => part.pins.map((pin) => [pin.id, `${part.reference}.${pin.number}`] as const)));
    expect(Object.fromEntries(built.map((net) => [net.name, net.pinIds.flatMap((id) => names.get(id) ?? []).sort()])))
      .toEqual(Object.fromEntries(Object.entries(nets).map(([net, pins]) => [net, [...pins].sort()])));
  });

  test("revoking live MCP writes after first receipt prevents every later command unit", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const original = domain.designer.dispatchOperation.bind(domain.designer);
    const dispatch = spyOn(domain.designer, "dispatchOperation").mockImplementation(async (...args) => {
      const result = await original(...args);
      settings.mcpAllowWrites = false;
      return result;
    });
    const result = await call(session, "designer_place_components", placement("revoke", 2));
    expect(result.isError).toBe(true);
    expect(result.data).toMatchObject({ status: "partial", appliedCount: 1 });
    expect((await snapshot()).parts).toHaveLength(1);
    expect((await snapshot()).revision).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const proposalId = String(result.data.proposalId);
    await disconnect(session);
    expect(await applier.getOutcome(`native:${proposalId}`)).toMatchObject({ status: "partial", appliedOps: 1 });
    expect((await snapshot()).parts).toHaveLength(1);
    dispatch.mockRestore();
  });

  test("same display names have separate actors, pins and action identities; disconnect revokes allowance", async () => {
    const first = await initialize();
    const second = await initialize();
    expect(first).not.toBe(second);
    const otherId = (await domain.designer.createDesign({ name: "Second MCP target" })).id;
    await call(first, "designer_use_design", { designId });
    await call(second, "designer_use_design", { designId: otherId });
    await call(first, "designer_place_components", placement("same_action", 1));
    await call(second, "designer_place_components", placement("same_action", 1));
    expect((await snapshot()).parts).toHaveLength(1);
    expect((await snapshot(otherId)).parts).toHaveLength(1);
    const chats = await store.conversations.listChats();
    expect(chats).toHaveLength(2);
    const firstProposal = (await store.proposals.listByChat(chats[0]!.id))[0]!;
    const secondProposal = (await store.proposals.listByChat(chats[1]!.id))[0]!;
    expect(nativeIdentity(firstProposal).actorScope).not.toBe(nativeIdentity(secondProposal).actorScope);
    const live = firstProposal.envelope.designId === designId ? firstProposal : secondProposal;
    const actor = nativeIdentity(live).actorScope;
    policy.allow({ chatId: live.chatId, actorId: actor, toolName: "designer_propose_schematic_deletions", maxRisk: "destructive", proposalKind: "designer_schematic_deletions",
      scopeKey: live.scopeKey, payloadFingerprint: nativeIdentity(live).argumentFingerprint, revision: live.revisionAtCreate ?? null });
    expect(policy.list(live.chatId)).toHaveLength(1);
    await disconnect(first);
    expect(policy.list(live.chatId)).toHaveLength(0);
    expect(actors.canApprove(live)).toBe(false);
    expect((await call(first, "designer_get_design_summary")).response.status).toBe(404);
    expect((await call(second, "designer_get_design_summary")).isError).not.toBe(true);
  });

  test("explicit broad consent covers future action/revision only in live actor session; disconnect removes it", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    await call(session, "designer_place_components", placement("consent", 2));
    const deletion = { action_id: `delete_first_${designId}`, title: "Delete C1", summary: "Remove C1",
      entities: [{ entityId: "C1", entityKind: "part" }] };
    const first = await call(session, "designer_propose_schematic_deletions", deletion);
    const proposal = (await store.proposals.get(String(first.data.proposalId)))!;
    const grant = allowNativeSession({ store, policy, authorize: (item) => actors.canApprove(item) }, proposal);
    expect(grant.actorId).toBeUndefined();
    expect(grant.scopeKey).toBe(proposal.scopeKey);
    await proposals.approve({ proposalId: proposal.id, actor: "user", decidedBy: "desktop" });
    await proposals.apply({ proposalId: proposal.id, operationId: `native:${proposal.id}` });
    const next = await call(session, "designer_propose_schematic_deletions", { ...deletion,
      action_id: `delete_second_${designId}`, entities: [{ entityId: "C2", entityKind: "part" }] });
    expect(next.data).toMatchObject({ status: "ok", appliedCount: 1 });
    expect((await snapshot()).parts).toHaveLength(0);
    expect((await snapshot()).revision).toBe(4);
    await domain.designer.undo(designId, UI_SESSION);
    expect((await snapshot()).parts).toHaveLength(1);
    await disconnect(session);
    expect(policy.list(proposal.chatId)).toHaveLength(0);
    expect(new SessionWritePolicy().list(proposal.chatId)).toHaveLength(0);
    const other = await initialize();
    await call(other, "designer_use_design", { designId });
    const denied = await call(other, "designer_propose_schematic_deletions", { ...deletion,
      action_id: `delete_fresh_${designId}`, entities: [{ entityId: "C2", entityKind: "part" }] });
    expect(denied.data).toMatchObject({ status: "pending", appliedCount: 0 });
    expect((await snapshot()).parts).toHaveLength(1);
  });

  test("stale, changed action target and foreign actor fail; live flag revocation prevents mutation", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    await call(session, "designer_place_components", placement("immutable", 1));
    const deletion = await call(session, "designer_propose_schematic_deletions", { action_id: `delete_stale_${designId}`, title: "Delete C1",
      summary: "Remove C1", entities: [{ entityId: "C1", entityKind: "part" }] });
    const proposalId = String(deletion.data.proposalId);
    await call(session, "designer_place_components", placement("next", 1));
    await proposals.approve({ proposalId, actor: "user", decidedBy: "desktop" });
    await expect(proposals.apply({ proposalId, operationId: `native:${proposalId}`, authorize: (item) => actors.canApprove(item) })).rejects.toThrow();
    expect((await snapshot()).parts).toHaveLength(2);
    const other = (await domain.designer.createDesign({ name: "Changed action target" })).id;
    const conflict = await call(session, "designer_place_components", { ...placement("immutable", 1), designId: other });
    expect(conflict.isError).toBe(true);
    expect(JSON.stringify(conflict.value)).toContain("OPERATION_IDENTITY_CONFLICT");
    expect((await snapshot(other)).parts).toHaveLength(0);
    const proposal = (await store.proposals.get(proposalId))!;
    const foreign = { ...proposal, envelope: { ...proposal.envelope, nativeIdentity: { ...nativeIdentity(proposal), actorScope: `mcp:${crypto.randomUUID()}` } } };
    const operationId = `native:${proposalId}`;
    expect(await applier.apply({ proposal: foreign, operationId })).toMatchObject({ status: "failed", appliedOps: 0,
      failedOps: [{ error: "OPERATION_IDENTITY_CONFLICT" }] });
    settings.mcpAllowWrites = false;
    expect(actors.canApprove(proposal)).toBe(false);
    const policyDecided = { ...proposal, decision: { actor: "policy" as const, policyId: "test", decidedAt: proposal.createdAt } };
    expect(await applier.apply({ proposal: policyDecided, operationId })).toMatchObject({ status: "failed", appliedOps: 0,
      failedOps: [{ error: "MCP_ACTOR_DENIED" }] });
    expect((await snapshot()).parts).toHaveLength(2);
  });

  test("read-only, wrong token and foreign origin rejected; disabled setting closes sessions", async () => {
    expect((await rpc("initialize", {}, undefined, { authorization: "Bearer wrong-token" })).response.status).toBe(401);
    expect((await rpc("initialize", {}, undefined, { origin: "https://evil.example" })).response.status).toBe(403);
    expect((await rpc("initialize", {}, undefined, { host: "evil.example" })).response.status).toBe(403);
    settings.mcpAllowWrites = false;
    const session = await initialize();
    const catalog = await rpc("tools/list", undefined, session);
    const entries = (catalog.value.result as { tools: Array<{ name: string }> }).tools;
    expect(entries.some((item) => item.name === "designer_place_components")).toBe(false);
    const denied = await call(session, "designer_place_components", { ...placement("readonly"), designId });
    expect(denied.isError ?? Boolean(denied.value.error)).toBe(true);
    expect((await snapshot()).parts).toHaveLength(0);
    settings.mcpEnabled = false;
    expect((await rpc("tools/list", undefined, session)).response.status).toBe(503);
    settings.mcpEnabled = true;
    expect((await rpc("tools/list", undefined, session)).response.status).toBe(404);
  });

  test("non-standard origins are refused although a parsed URL gives them all the same null origin", async () => {
    for (const origin of ["evil://x", "app://other", "app://openpcb", "null"]) {
      expect((await rpc("initialize", {}, undefined, { origin })).response.status).toBe(403);
    }
  });

  test("the build prompt is offered only while writes are on", async () => {
    settings.mcpAllowWrites = false;
    const session = await initialize();
    const listed = (await rpc("prompts/list", undefined, session)).value.result as { prompts: Array<{ name: string }> };
    expect(listed.prompts.map((item) => item.name)).toEqual(["openpcb-review-schematic", "openpcb-drc-triage", "openpcb-bom-check"]);
    expect((await rpc("prompts/get", { name: "openpcb-build-circuit", arguments: { spec: "LED" } }, session)).value)
      .toMatchObject({ error: { code: -32602 } });
    for (const { name } of listed.prompts) {
      const body = JSON.stringify((await rpc("prompts/get", { name }, session)).value.result);
      expect(body).not.toMatch(/designer_propose|designer_place|compile_circuit/);
    }
  });

  test("changing the in-app context size keeps the MCP session, which always reads with the large limits", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    Object.assign(settings, { contextSizePreference: "small" });
    const seeded = await call(session, "designer_place_components", placement("limits", 1));
    expect(seeded.isError).not.toBe(true);
    const real = await snapshot();
    const read = spyOn(domain.designer, "getSchematicProjection").mockResolvedValue({ ...real,
      parts: Array.from({ length: 600 }, (_, index) => ({ ...real.parts[0]!, id: `p${index}`, reference: `C${index}` })) });
    try {
      Object.assign(settings, { contextSizePreference: "medium" });
      const summary = await call(session, "designer_get_design_summary");
      expect(summary.response.status).toBe(200);
      expect(summary.data).toMatchObject({ ok: true, truncated: true });
      expect(String(summary.data.truncationNotice)).toMatch(/^Cut to fit .*only part of the result before that/);
      const shown = (summary.data.schematic as { parts: unknown[] }).parts;
      expect(shown.length).toBeGreaterThan(200);
    } finally { read.mockRestore(); }
  });

  test("a failure without data reaches the client with its verdict, warnings and error, never as null", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const bom = spyOn(domain.designer, "getBomProjection").mockResolvedValue(null);
    try {
      const failed = await rpc("tools/call", { name: "designer_get_bom", arguments: {} }, session);
      const result = failed.value.result as { isError: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(result.content.map((item) => item.text)).not.toContain("null");
      const message = `Design '${designId}' not found.`;
      expect(result.content[0]!.text).toBe(message);
      expect(JSON.parse(result.content[1]!.text)).toEqual({ ok: false, status: "error", summary: message,
        errorCode: "tool_failed", errorMessage: message, warnings: [message], truncated: false });
    } finally { bom.mockRestore(); }
    const refused = await call(session, "designer_get_bom", { designId: "gone" });
    expect(refused.data).toMatchObject({ ok: false, status: "error", errorCode: "DESIGN_TARGET_STALE", candidates: [{ designId: "gone" }] });
    expect(refused.data.warnings).toEqual([refused.data.errorMessage]);
  });

  test("a tool field that shares an envelope name keeps its place and the envelope value stays readable", () => {
    const { modelData } = mcpToolResult({ name: "designer_get_bom", description: "", effect: "read", inputSchema: { type: "object", properties: {} } } as never,
      { ok: true, data: { summary: { lines: 3 }, warnings: ["Row 1 has no MPN."] }, summary: "BOM rev 4: 3 line(s).", sources: [], warnings: ["Row 1 has no MPN."], truncated: false, limits: {} } as never);
    expect(modelData).toMatchObject({ ok: true, status: "ok", summary: { lines: 3 }, warnings: ["Row 1 has no MPN."], toolResult: { summary: "BOM rev 4: 3 line(s)." } });
    expect((modelData as { toolResult: object }).toolResult).not.toHaveProperty("warnings");
  });

  test("the BOM reads as lines without ids or empty fields, with equal warnings put together", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    await call(session, "designer_place_components", placement("bom", 2));
    const bom = await call(session, "designer_get_bom");
    expect(bom.data).toMatchObject({ ok: true, status: "ok", design_revision: 2, lines: [{ refs: "C1 C2", quantity: 2 }], totals: { lines: 1, parts: 2 } });
    expect(JSON.stringify(bom.data.lines)).not.toMatch(/null|""|[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect((bom.data.warnings as string[]).filter((text) => text.startsWith("C1, C2: ")).length).toBe((bom.data.warnings as string[]).length);
  });

  test("proposal results carry a compact reference instead of the staged envelope", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const placed = await call(session, "designer_place_components", placement("compact", 2));
    expect(placed.data).toMatchObject({ ok: true, status: "ok", proposalStatus: "applied", kind: "designer_place_components",
      risk: expect.any(String), designId, baseRevision: 0, appliedCount: 2, failedCount: 0 });
    expect(placed.data).not.toHaveProperty("envelope");
    expect(placed.data).not.toHaveProperty("outcome");
    expect((placed.data.results as Array<{ createdEntityId: string; revision: number }>).map((item) => item.revision)).toEqual([1, 2]);
    const stored = (await store.proposals.get(String(placed.data.proposalId)))!;
    expect(stored.envelope.payload).toBeDefined();
    const dispatch = spyOn(domain.designer, "dispatchOperation").mockRejectedValue(new Error("disk full"));
    try {
      const failed = await call(session, "designer_place_components", placement("compact_failed", 1));
      expect(failed.isError).toBe(true);
      expect(failed.data).toMatchObject({ ok: false, status: "failed", summary: "failed: designer_place_components",
        errorCode: "tool_failed", appliedCount: 0, proposalStatus: "failed", failedCount: 1, toolResult: { status: "error" } });
      expect((failed.value.result as { content: Array<{ text: string }> }).content[0]!.text).toBe("failed: designer_place_components");
      expect(JSON.stringify(failed.data.skipped)).toContain("disk full");
      expect(String(failed.data.errorMessage)).toContain("disk full");
    } finally { dispatch.mockRestore(); }
  });

  test("parts without coordinates and nets through wires, as the edits description says, are accepted and placed", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const listed = (await rpc("tools/list", undefined, session)).value.result as { tools: Array<{ name: string; description: string }> };
    const description = listed.tools.find((item) => item.name === "designer_propose_schematic_edits")!.description;
    const parts = Array.from({ length: 2 }, () => ({ componentId: domain.componentId }));
    const request = { title: "Decoupling", summary: "Place two capacitors", parts };
    // The schema is a fixed contract, so the description has to send supplies and named nets elsewhere.
    for (const entry of [{ powerPorts: [{ kind: "gnd" }] }, { labels: [{ text: "SDA" }] }]) {
      const refused = await call(session, "designer_propose_schematic_edits", { ...request, ...entry });
      expect(refused.data).toMatchObject({ errorCode: "schema_invalid" });
      expect(description).toContain(Object.keys(entry)[0]!);
    }
    expect(description).toMatch(/powerPorts or labels, which require a positionNm: .*designer_propose_schematic_wires with a \{ "net": "GND" \} target/);
    expect((await call(session, "designer_propose_schematic_edits", request)).data).toMatchObject({ ok: true, status: "ok", appliedCount: 2 });
    const wired = await call(session, "designer_propose_schematic_wires", { title: "Nets", summary: "Connect supplies and SDA",
      wires: [["C1.1", "+5V"], ["C1.2", "GND"], ["C2.1", "SDA"], ["C2.2", "GND"]].map(([source, net]) => ({ source, target: { net } })) });
    expect(wired.data).toMatchObject({ ok: true, status: "ok" });
    const placed = await snapshot();
    expect(placed.parts).toHaveLength(2);
    expect(placed.primitives).toHaveLength(4);
    expect(placed.nets.map((net) => net.name).sort()).toEqual(["+5V", "GND", "SDA"]);
  });

  test("a parts call over the limit changes nothing and says so, and smaller calls place every part once", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const edit = (name: string, count: number) => call(session, "designer_propose_schematic_edits", { action_id: `edit_${name}_${designId}`,
      title: "Capacitor bank", summary: `Place ${count} capacitors`, parts: Array.from({ length: count }, () => ({ componentId: domain.componentId })) });
    const cut = await edit("all", 25);
    expect(cut.isError).toBe(true);
    expect(cut.data).toMatchObject({ ok: false, status: "error",
      errorMessage: "Only the first 20 part operation(s) fit into one call. Nothing was changed. Send everything again in smaller calls." });
    // Nobody is asked to decide about half an edit.
    expect(cut.data).not.toHaveProperty("proposalId");
    expect((await call(session, "assistant_list_pending_proposals")).data).toMatchObject({ total: 0 });
    expect((await snapshot()).parts).toHaveLength(0);
    // The key was not used up.
    expect((await edit("all", 20)).data).toMatchObject({ ok: true, status: "ok", appliedCount: 20 });
    expect((await edit("second", 5)).data).toMatchObject({ ok: true, status: "ok", appliedCount: 5 });
    expect((await snapshot()).parts).toHaveLength(25);
  });

  test("a deletion over the limit waits as far as it goes, and once applied asks for the rest only", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    for (const [name, count] of [["a", 20], ["b", 20], ["c", 1]] as const) await call(session, "designer_place_components", placement(`many_${name}`, count));
    const args = { action_id: `delete_many_${designId}`, title: "Clear", summary: "Delete 41 capacitors",
      entities: (await snapshot()).parts.map((part) => ({ entityKind: "part", entityId: part.id })) };
    const held = await call(session, "designer_propose_schematic_deletions", args);
    expect(held.data).toMatchObject({ status: "pending", truncated: true });
    const proposalId = String(held.data.proposalId);
    await proposals.approve({ proposalId, actor: "user", decidedBy: "desktop" });
    await proposals.apply({ proposalId, operationId: `native:${proposalId}`, authorize: (item) => actors.canApprove(item) });
    const replay = await call(session, "designer_propose_schematic_deletions", args);
    expect(replay.data).toMatchObject({ appliedCount: 40, truncated: true });
    expect(String(replay.data.truncationNotice)).toContain("send the rest in a further call");
    expect((await snapshot()).parts).toHaveLength(1);
  });

  test("an apply that broke off with an unknown outcome is an error, not an approval", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const apply = spyOn(proposals, "apply").mockRejectedValue(new Error("database is locked"));
    try {
      const broken = await call(session, "designer_place_components", placement("unknown_outcome", 1));
      expect(broken.isError).toBe(true);
      expect(broken.data).toMatchObject({ ok: false, status: "error", proposalStatus: "approved" });
      expect((broken.value.result as { content: Array<{ text: string }> }).content[0]!.text).toBe("database is locked");
      expect(String(broken.data.errorMessage)).toContain("read the design before you try again");
    } finally { apply.mockRestore(); }
  });

  test("a read that stopped at the tool's own limit says how to get the rest", () => {
    const notice = (name: string, rows: number) => String((mcpToolResult(
      { name, description: "", effect: "read", inputSchema: { type: "object", properties: { query: {}, limit: {} } } } as never,
      { ok: true, data: { results: Array.from({ length: rows }, () => "x".repeat(900)) }, sources: [], warnings: [], truncated: true, limits: {} } as never,
    ).modelData as { truncationNotice: string }).truncationNotice);
    expect(notice("library_search_components", 10)).toContain("Raise limit (at most 50)");
    expect(notice("library_search_components", 50)).toContain("Ask for less");
    expect(notice("library_search_components", 50)).not.toContain("Raise limit");
    expect(notice("library_resolve_bom", 10)).toContain("beyond the first 30");
    expect(notice("library_get_component_detail", 5)).not.toContain("Ask for less");
  });

  test("a repeated action_id reports how its proposal really ended and asks for a new one", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    await call(session, "designer_place_components", placement("closed", 2));
    const deletion = (name: string) => ({ action_id: `delete_${name}_${designId}`, title: "Delete C1", summary: "Remove C1",
      entities: [{ entityId: "C1", entityKind: "part" }] });
    const first = await call(session, "designer_propose_schematic_deletions", deletion("refused"));
    expect((await call(session, "designer_propose_schematic_deletions", deletion("refused"))).data)
      .toMatchObject({ ok: true, status: "pending", proposalStatus: "pending" });
    await proposals.reject({ proposalId: String(first.data.proposalId), decidedBy: "desktop", reason: "C1 is needed" });
    const rejected = await call(session, "designer_propose_schematic_deletions", deletion("refused"));
    expect(rejected.isError).toBe(true);
    expect(rejected.data).toMatchObject({ ok: false, status: "rejected", proposalStatus: "rejected", reason: "C1 is needed" });
    expect(String(rejected.data.errorMessage)).toContain("rejected (C1 is needed)");
    expect(String(rejected.data.errorMessage)).toContain("new action_id");
    const second = await call(session, "designer_propose_schematic_deletions", deletion("stale"));
    expect(second.data).toMatchObject({ status: "pending" });
    await call(session, "designer_place_components", placement("closed_next", 1));
    await proposals.approve({ proposalId: String(second.data.proposalId), actor: "user", decidedBy: "desktop" });
    await expect(proposals.apply({ proposalId: String(second.data.proposalId), operationId: `native:${second.data.proposalId}` })).rejects.toThrow();
    const record = (await store.proposals.get(String(second.data.proposalId)))!;
    expect(record).toMatchObject({ status: "failed", reason: expect.any(String) });
    const stale = await call(session, "designer_propose_schematic_deletions", deletion("stale"));
    expect(stale.data).toMatchObject({ ok: false, status: "failed", proposalStatus: "failed", reason: record.reason });
    const third = await call(session, "designer_propose_schematic_deletions", deletion("again"));
    expect(third.data).toMatchObject({ ok: true, status: "pending" });
    await store.proposals.transition(String(third.data.proposalId), ["pending"], "invalidated", { reason: "revision_conflict" });
    expect((await call(session, "designer_propose_schematic_deletions", deletion("again"))).data)
      .toMatchObject({ ok: false, status: "invalidated", reason: "revision_conflict" });
  });

  test("an unexpected exception is logged without arguments and answered; denial and cancellation stay with AgentKit", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const log = spyOn(domain.ctx.logger, "error").mockImplementation(() => undefined);
    const run = spyOn(domain.designer, "runErc").mockRejectedValue(new Error("SQLITE_IOERR at /home/someone/data.sqlite"));
    try {
      const crashed = await call(session, "designer_run_erc", { designId });
      expect(crashed.isError).toBe(true);
      expect(crashed.data).toMatchObject({ ok: false, status: "error", errorCode: "exec_failed", phase: "execution" });
      expect(log).toHaveBeenCalledTimes(1);
      const [, entry] = log.mock.calls[0]! as [string, { id: string }];
      expect(entry).toEqual({ id: expect.any(String), tool: "designer_run_erc", errorMessage: "SQLITE_IOERR at /home/someone/data.sqlite" });
      expect(String(crashed.data.errorMessage)).toContain(entry.id);
      expect(JSON.stringify(crashed.value)).not.toContain("/home/someone");
      run.mockRejectedValue(new NotFoundError("Design sheet is missing."));
      expect(String((await call(session, "designer_run_erc", { designId })).data.errorMessage)).toContain("Design sheet is missing");
      for (const error of [new Error("MCP_ACTOR_DENIED"), new DOMException("stopped", "AbortError"), new LeaseLostError("task")]) {
        log.mockClear();
        run.mockRejectedValue(error);
        const passed = await call(session, "designer_run_erc", { designId });
        expect(passed.isError).toBe(true);
        expect(Object.keys(passed.data).sort()).toEqual(["errorCode", "errorMessage", "phase", "retryable"]);
        expect(log).not.toHaveBeenCalled();
      }
    } finally { run.mockRestore(); log.mockRestore(); }
  });

  test("DRC summary separates waived violations and never hides ignored rules", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const real = (await domain.designer.runDrc(designId))!;
    const violation = (id: string, severity: "error" | "warning", waived?: boolean) => ({ id, code: "TRACE_WIDTH_MIN", ruleClass: "width",
      severity, message: id, anchors: [], ...(waived ? { waived } : {}) }) as unknown as (typeof real.violations)[number];
    const run = spyOn(domain.designer, "runDrc");
    try {
      run.mockResolvedValue({ ...real, violations: [violation("a", "error", true), violation("b", "warning"), violation("c", "error")],
        summary: { errors: 1, warnings: 1, infos: 0 } });
      const open = await call(session, "designer_run_drc");
      expect(open.data.summary).toBe("DRC: 2 active violation(s) (1 error(s), 1 warning(s), 0 info), 1 waived.");
      expect((open.data.violations as Array<{ id: string }>).map((item) => item.id)).toEqual(["c", "b", "a"]);
      expect(open.data.warnings).toEqual([
        "Not checked: trace width for current and spacing for voltage. No net class has a current or voltage.",
      ]);
      run.mockResolvedValue({ ...real, violations: [], summary: { errors: 0, warnings: 0, infos: 0 },
        evidence: { ...real.evidence!, ignoredRuleClasses: ["clearance"], ignoredRuleCodes: ["DRC_RULE_INEFFECTIVE"] } });
      const ignored = (await call(session, "designer_run_drc")).data.summary;
      expect(ignored).toContain("INCOMPLETE");
      expect(ignored).toContain("rule classes clearance");
      expect(ignored).toContain("rule codes DRC_RULE_INEFFECTIVE");
    } finally { run.mockRestore(); }
  });

  test("oversized data is cut to valid JSON that keeps the verdict, warnings and whole surrogate pairs", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const real = (await domain.designer.runErc(designId))!;
    const bomBase = (await domain.designer.getBomProjection(designId))!;
    const textOf = async (name: string, args: Record<string, unknown> = {}) => {
      const result = (await rpc("tools/call", { name, arguments: args }, session)).value.result as { content: Array<{ text: string }> };
      return result.content.at(-1)!.text;
    };
    const erc = spyOn(domain.designer, "runErc");
    const bom = spyOn(domain.designer, "getBomProjection");
    try {
      erc.mockResolvedValue({ ...real, violations: Array.from({ length: 500 }, (_, index) => ({ code: "PIN_UNCONNECTED",
        severity: index === 499 ? "error" : "warning", message: `Pin ${index} of a part is not connected.`, anchors: [] })) as unknown as typeof real.violations });
      const many = await textOf("designer_run_erc", { limit: 500 });
      expect(many.length).toBeLessThanOrEqual(24_000);
      expect(many.length).toBeGreaterThan(22_000);
      const cut = JSON.parse(many) as { violations: Array<{ message: string }>; omittedItems: { violations: number } } & Record<string, unknown>;
      expect(cut).toMatchObject({ ok: true, status: "ok", truncated: true, summary: expect.stringContaining("ERC: 500 violation(s)") });
      expect(cut.violations[0]!.message).toBe("Pin 499 of a part is not connected.");
      expect(cut.violations.length + cut.omittedItems.violations).toBe(500);
      expect(String(cut.truncationNotice)).toContain("Cut to fit 24000 characters");
      expect(String(cut.truncationNotice)).toContain("openpcb://design/");

      const warnings = Array.from({ length: 40 }, (_, index) => `R${index}: value ${index} has no MPN.`);
      for (const offset of ["", "x"]) {
        bom.mockResolvedValue({ ...bomBase, warnings, rows: [{ refs: [], value: `${offset}${"\u{1F600}".repeat(30_000)}` }] as unknown as typeof bomBase.rows });
        const emoji = await textOf("designer_get_bom");
        expect(emoji.length).toBeLessThanOrEqual(24_000);
        expect(emoji).not.toMatch(/\\ud[89a-f]/i);
        const parsed = JSON.parse(emoji) as { lines: Array<{ value: string }>; warnings: string[] };
        expect(parsed.lines[0]!.value.isWellFormed()).toBe(true);
        expect(parsed.warnings).toEqual(warnings);
      }
      const wide = JSON.stringify(mcpToolResult(domain.registry.get("designer_get_schematic_connectivity")!.definition, { ok: true, sources: [], warnings: [], truncated: false,
        data: { revision: bomBase.revision, ...Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => [`net-${index}`, `value ${index}`])) } } as unknown as AiToolResult).modelData);
      expect(wide.length).toBeLessThanOrEqual(24_000);
      expect(wide.length).toBeGreaterThan(22_000);
      expect(JSON.parse(wide)).toMatchObject({ ok: true, revision: bomBase.revision, omittedFieldCount: expect.any(Number) });
    } finally { erc.mockRestore(); bom.mockRestore(); }
  });

  test("a cut connectivity read names the routes that return every part with its pins", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const placed = await call(session, "designer_place_components", placement("routes", 1));
    const partId = (placed.data.results as Array<{ createdEntityId: string }>)[0]!.createdEntityId;
    const real = await snapshot();
    const parts = Array.from({ length: 260 }, (_, index) => index === 259 ? real.parts[0]! : ({ ...real.parts[0]!, id: `p${index}`,
      reference: `X${index}`, pins: real.parts[0]!.pins.map((pin) => ({ ...pin, id: `p${index}:${pin.id}` })) }));
    const large = { ...parts[0]!, id: "mcu", reference: "U1", pins: Array.from({ length: 400 }, (_, index) => ({ ...parts[0]!.pins[0]!, id: `pin-${index}`, name: `PIN_${index}` })) };
    const read = spyOn(domain.designer, "getSchematicProjection").mockResolvedValue({ ...real, parts: [...parts, large] });
    try {
      for (const args of [{}, { includePins: false, includeNets: false, includeWires: false }]) {
        const cut = await call(session, "designer_get_schematic_connectivity", args);
        expect((cut.data.parts as unknown[]).length).toBeLessThan(200);
        const notice = String(cut.data.truncationNotice);
        expect(notice).toContain("openpcb://design/{designId}/schematic");
        expect(notice).toContain("designer_get_part_detail");
      }
      const detail = await call(session, "designer_get_part_detail", { referenceOrPartId: partId });
      expect(detail.data).toMatchObject({ truncated: false, status: "resolved" });
      expect((detail.data.part as { pins: unknown[] }).pins).toHaveLength(real.parts[0]!.pins.length);
      const mcu = await call(session, "designer_get_part_detail", { referenceOrPartId: "U1" });
      const shown = (mcu.data.part as { pins: unknown[] }).pins.length;
      expect(shown).toBeLessThan(400);
      expect(mcu.data.omittedItems).toEqual({ "part.pins": 400 - shown });
      expect(String(mcu.data.truncationNotice)).toContain("openpcb://design/{designId}/schematic");
      expect(String(mcu.data.truncationNotice)).not.toContain("designer_get_part_detail");
      const resource = await rpc("resources/read", { uri: `openpcb://design/${designId}/schematic` }, session);
      const complete = JSON.parse((resource.value.result as { contents: Array<{ text: string }> }).contents[0]!.text) as { parts: typeof parts };
      expect(complete.parts).toHaveLength(261);
      expect(complete.parts.at(-1)!.pins).toHaveLength(400);
    } finally { read.mockRestore(); }
  });

  test("cuts inside rows are counted by path, and a long list of them stays bounded", () => {
    const definition = domain.registry.get("designer_get_schematic_connectivity")!.definition;
    const pins = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `pin-${index}`, name: "x".repeat(120) }));
    const cut = (data: unknown) => {
      const modelData = mcpToolResult(definition, { ok: true, data, warnings: [], sources: [], truncated: false } as unknown as AiToolResult)
        .modelData as Record<string, unknown>;
      expect(JSON.stringify(modelData).length).toBeLessThanOrEqual(24_000);
      return modelData as { parts: Array<{ pins: unknown[] }>; omittedItems: Record<string, number>; otherShortenedLists?: number };
    };
    const one = cut({ parts: [{ id: "u1", pins: pins(200) }, ...Array.from({ length: 30 }, (_, index) => ({ id: `r${index}`, pins: pins(2) }))] });
    expect(one.parts).toHaveLength(31);
    expect(one.omittedItems).toEqual({ "parts[0].pins": 200 - one.parts[0]!.pins.length });
    expect(one).not.toHaveProperty("otherShortenedLists");
    const many = cut({ rows: [Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`net${index}`, Array(300).fill("pin")]))], tail: Array(300).fill("pin") });
    expect(Object.keys(many.omittedItems)).toHaveLength(20);
    expect(many.omittedItems.tail).toBeGreaterThan(0);
    expect(many.otherShortenedLists).toBeGreaterThan(0);
  });

  test("a component id in a failure message is no error code, and a refused write is not a partial one", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const unknown = await call(session, "designer_place_components", { action_id: `unknown_${designId}`, components: [{ componentId: "NE555", quantity: 1 }] });
    expect(unknown.isError).toBe(true);
    expect(String(unknown.data.errorMessage)).toContain("NE555: ");
    expect(unknown.data.errorCode).toBe("tool_failed");
    const unresolved = await call(session, "compile_circuit", { version: 1, blocks: [{ id: "led0", recipe: "led_indicator" }],
      nets: [{ name: "VCC", ports: ["led0.IN"] }, { name: "GND", ports: ["led0.GND"] }], power: { vcc: "VCC", gnd: "GND" } });
    expect(unresolved.data).toMatchObject({ ok: false, status: "unresolved", errorCode: "tool_failed", toolResult: { status: "error" } });
    expect((await snapshot()).parts).toHaveLength(0);
    await call(session, "designer_place_components", placement("identity", 1));
    expect((await call(session, "designer_place_components", placement("identity", 2))).data.errorCode).toBe("OPERATION_IDENTITY_CONFLICT");
  });

  test("absent, changed and deleted design targets are refused with candidates; explicit id and pin still work", async () => {
    const otherId = (await domain.designer.createDesign({ name: "Other target" })).id;
    const session = await initialize();
    const none = await call(session, "designer_get_design_summary");
    expect(none.isError).toBe(true);
    expect(none.data.errorCode).toBe("DESIGN_TARGET_AMBIGUOUS");
    expect(String(none.data.errorMessage)).toContain("designer_use_design");
    expect((none.data.candidates as Array<{ designId: string }>).map((item) => item.designId).sort()).toEqual([designId, otherId].sort());
    setActiveDesignId(designId);
    expect((await call(session, "designer_get_design_summary")).isError).not.toBe(true);
    setActiveDesignId(otherId);
    const changed = await call(session, "designer_place_components", placement("ui_switched", 1));
    expect(changed.isError).toBe(true);
    expect(changed.data).toMatchObject({ errorCode: "DESIGN_TARGET_AMBIGUOUS", candidates: [
      { designId, name: "MCP real domain", source: "session" }, { designId: otherId, name: "Other target", source: "ui-active" }] });
    setActiveDesignId(null);
    const closed = await call(session, "designer_place_components", placement("ui_closed", 1));
    expect(closed.data).toMatchObject({ errorCode: "DESIGN_TARGET_AMBIGUOUS",
      candidates: [{ designId, source: "session" }, { designId: otherId, source: "available" }] });
    expect((await snapshot()).parts).toHaveLength(0);
    expect((await snapshot(otherId)).parts).toHaveLength(0);
    const explicit = await call(session, "designer_place_components", { ...placement("explicit", 1), designId: otherId });
    expect(explicit.data).toMatchObject({ status: "ok", appliedCount: 1, designId: otherId });
    setActiveDesignId(designId);
    expect((await call(session, "designer_use_design", { designId: otherId })).data).toMatchObject({ ok: true, pinnedDesignId: otherId });
    expect((await call(session, "designer_get_design_summary")).isError).not.toBe(true);
    await deleteDesign(otherId);
    const stale = await call(session, "designer_get_design_summary");
    expect(stale.isError).toBe(true);
    expect(stale.data).toMatchObject({ errorCode: "DESIGN_TARGET_STALE", candidates: [{ designId: otherId, source: "pinned" }] });
    const gone = await call(session, "designer_get_design_summary", { designId: otherId });
    expect(gone.data).toMatchObject({ errorCode: "DESIGN_TARGET_STALE", candidates: [{ designId: otherId, source: "explicit" }] });
    await call(session, "designer_use_design", { designId: null });
    expect((await call(session, "designer_get_design_summary")).isError).not.toBe(true);
    const unknown = await call(session, "designer_use_design", { designId: "no-such-design" });
    expect(unknown.isError).toBe(true);
    expect(unknown.data).toMatchObject({ errorCode: "DESIGN_NOT_FOUND",
      candidates: [{ designId, name: "MCP real domain", source: "available" }] });
    expect(String(unknown.data.errorMessage)).toBe("DESIGN_NOT_FOUND: Design 'no-such-design' does not exist, so nothing was pinned. " +
      `Candidates: "MCP real domain" ('${designId}'). Pass designId, or call designer_use_design to pin this session ` +
      "(designer_list_designs lists ids).");
    const summary = await call(session, "designer_get_design_summary");
    expect(summary.isError).not.toBe(true);
    expect((await snapshot()).parts).toHaveLength(0);
  });

  const sessionChat = () => actors.sessions()[0]!.chatId;
  const primaries = (chatId = sessionChat()) => domain.contextStore.listBindings(chatId)
    .filter((item) => item.kind === "design" && item.role === "primary" && item.status === "active").map((item) => item.refId);

  test("switching a session's design leaves exactly the last one bound, and resolving moves an existing pin", async () => {
    const other = (await domain.designer.createDesign({ name: "Switch target" })).id;
    const third = (await domain.designer.createDesign({ name: "Third board" })).id;
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    expect((await call(session, "designer_resolve_design", { query: "Switch target" })).data).toMatchObject({ status: "already-bound-to-other-design" });
    expect(primaries()).toEqual([designId]);
    const switched = await call(session, "designer_resolve_design", { query: "Switch target", allowAlreadyBound: true });
    expect(switched.data).toMatchObject({ status: "resolved", resolvedDesign: { id: other },
      session: { boundDesignId: other, pinnedDesignId: other, message: expect.stringContaining("calls without designId act on it") } });
    expect(primaries()).toEqual([other]);
    const placed = await call(session, "designer_place_components", placement("after_switch", 1));
    expect(placed.data).toMatchObject({ status: "ok", appliedCount: 1, designId: other });
    expect((await snapshot()).parts).toHaveLength(0);
    await call(session, "designer_resolve_design", { query: "Third board", allowAlreadyBound: true });
    expect(primaries()).toEqual([third]);
    await call(session, "designer_get_design_summary", { designId: other });
    expect(primaries()).toEqual([other]);
  });

  test("looking up the design read last does not move the pin", async () => {
    const reference = (await domain.designer.createDesign({ name: "Reference board" })).id;
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    await call(session, "designer_get_design_summary", { designId: reference });
    const lookup = await call(session, "designer_resolve_design", { query: "Reference board" });
    expect(lookup.data).toMatchObject({ status: "resolved", message: "Already bound to Reference board." });
    expect(lookup.data.session).toBeUndefined();
    expect((await call(session, "designer_place_components", placement("after_lookup", 1))).data).toMatchObject({ designId, appliedCount: 1 });
    expect((await snapshot(reference)).parts).toHaveLength(0);
  });

  test("replaying a creation moves no pin, and says so when the design was deleted", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const input = { name: "Short lived", action_id: "create_ShortLived_1" };
    const newId = String((await call(session, "designer_create_design", input)).data.designId);
    await call(session, "designer_use_design", { designId });
    await call(session, "designer_get_design_summary", { designId: newId });
    const replayed = await call(session, "designer_create_design", input);
    expect(replayed.data).toMatchObject({ status: "already_applied", session: { boundDesignId: newId, pinnedDesignId: designId,
      message: expect.stringContaining(`calls without designId act on '${designId}'`) } });
    await deleteDesign(newId);
    const gone = await call(session, "designer_create_design", input);
    expect(gone.data).toMatchObject({ status: "already_applied", session: { pinnedDesignId: designId } });
    const { message } = gone.data.session as { message: string };
    expect(message).toContain("no longer exists");
    expect(message).toContain("new action_id");
    expect((await domain.designer.listDesigns()).map((item) => item.id)).toEqual([designId]);
    expect((await call(session, "designer_place_components", placement("after_replay", 1))).data).toMatchObject({ designId, appliedCount: 1 });
  });

  test("the action_id of a creation is only promised to work within one session", async () => {
    const session = await initialize();
    const tools = ((await rpc("tools/list", undefined, session)).value.result as { tools: Array<{ name: string; description: string }> }).tools;
    const description = tools.find((item) => item.name === "designer_create_design")!.description;
    expect(description).toContain("within this MCP session");
    expect(description).toContain("after a reconnect, call designer_list_designs before retrying");
  });

  test("a session that already holds several primaries ends with one, or none when unpinned without a UI design", async () => {
    const other = (await domain.designer.createDesign({ name: "Second primary" })).id;
    const third = (await domain.designer.createDesign({ name: "Third primary" })).id;
    const session = await initialize();
    await call(session, "designer_list_designs");
    const corrupt = () => { for (const refId of [designId, other, third]) domain.contextStore.createBinding(sessionChat(),
      { id: crypto.randomUUID(), kind: "design", refId, label: refId, role: "primary", status: "active" }); };
    for (const target of [designId, other, third]) {
      corrupt();
      await call(session, "designer_use_design", { designId: target });
      expect(primaries()).toEqual([target]);
    }
    corrupt();
    await call(session, "designer_use_design", { designId: null });
    expect(primaries()).toEqual([]);
  });

  test("creating a design from a bound session rebinds it; the pin follows and replaying the action_id creates nothing", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const input = { name: "Created over MCP", action_id: "create_OverMcp_1" };
    const created = await call(session, "designer_create_design", input);
    expect(created.isError).not.toBe(true);
    const newId = String(created.data.designId);
    expect(created.data).toMatchObject({ status: "ok", appliedCount: 1, session: { boundDesignId: newId, pinnedDesignId: newId } });
    expect(newId).not.toBe(designId);
    expect(primaries()).toEqual([newId]);
    // With a designId the Designer would list, and by default open, the session's chat as one of its own.
    expect((await store.conversations.getChat(sessionChat()))?.metadata).toEqual({ source: "mcp-server" });
    const placed = await call(session, "designer_place_components", placement("into_created", 1));
    expect(placed.data).toMatchObject({ status: "ok", appliedCount: 1, designId: newId });
    expect((await snapshot()).parts).toHaveLength(0);

    const count = async () => (await domain.designer.listDesigns()).length;
    const before = await count();
    expect((await call(session, "designer_create_design", input)).data).toMatchObject({ status: "already_applied", designId: newId });
    const proposalId = String(created.data.proposalId);
    expect(await applier.getOutcome(`native:${proposalId}`)).toMatchObject({ status: "applied", appliedOps: 1 });
    expect(await proposals.apply({ proposalId, operationId: `native:${proposalId}` })).toMatchObject({ status: "applied", appliedOps: 1 });
    const renamed = await call(session, "designer_create_design", { ...input, name: "Different" });
    expect(renamed.isError).toBe(true);
    expect(JSON.stringify(renamed.value)).toContain("OPERATION_IDENTITY_CONFLICT");
    expect((await call(session, "designer_create_design", { name: "Bad key", action_id: "nope" })).isError).toBe(true);
    expect(await count()).toBe(before);

    await call(session, "designer_use_design", { designId });
    const late = await call(session, "designer_create_design", input);
    expect(late.data).toMatchObject({ status: "already_applied", session: { boundDesignId: designId, pinnedDesignId: designId } });
    expect(String((late.data.session as { message: string }).message)).toContain(`calls without designId act on '${designId}'`);
    expect(primaries()).toEqual([designId]);
    expect(await count()).toBe(before);
  });

  test("without a pin, a call after creation is refused rather than sent to the design used before", async () => {
    setActiveDesignId(designId);
    const session = await initialize();
    expect((await call(session, "designer_get_design_summary")).isError).not.toBe(true);
    const created = await call(session, "designer_create_design", { name: "Unpinned creation" });
    const newId = String(created.data.designId);
    expect(created.data).toMatchObject({ status: "ok", session: { boundDesignId: newId, pinnedDesignId: null } });
    const refused = await call(session, "designer_place_components", placement("unpinned", 1));
    expect(refused.data).toMatchObject({ errorCode: "DESIGN_TARGET_AMBIGUOUS",
      candidates: [{ designId: newId, source: "session" }, { designId, source: "ui-active" }] });
    expect((await snapshot()).parts).toHaveLength(0);
    setActiveDesignId(newId);
    expect((await call(session, "designer_place_components", placement("focused", 1))).data).toMatchObject({ designId: newId, appliedCount: 1 });
    const second = await call(session, "designer_create_design", { name: "Unpinned creation" });
    expect(second.data).toMatchObject({ status: "ok" });
    expect(primaries()).toEqual([String(second.data.designId)]);
    expect(second.data.designId).not.toBe(newId);
  });

  test("malformed JSON-RPC fails at the protocol layer without mutation and the session survives", async () => {
    const session = await initialize();
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" };
    const badJson = await fetch(url, { method: "POST", headers, body: "{not json" });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toMatchObject({ error: { code: -32700 } });
    const notRpc = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1 }) });
    expect(notRpc.status).toBe(400);
    expect(await notRpc.json()).toMatchObject({ error: { code: -32700 } });
    expect((await rpc("openpcb/does-not-exist", {}, session)).value).toMatchObject({ error: { code: -32601 } });
    expect((await rpc("tools/call", { name: "no_such_tool", arguments: {} }, session)).value).toMatchObject({ error: { code: -32602 } });
    const invalid = await call(session, "designer_place_components", { action_id: `place_invalid_${designId}`, components: "C1", designId });
    expect(invalid.isError).toBe(true);
    expect(invalid.data).toMatchObject({ errorCode: "schema_invalid", phase: "validation" });
    const oversized = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "designer_place_components", arguments: { designId, components: [], pad: "x".repeat(1_100_000) } } }) });
    expect(oversized.status).toBe(413);
    expect((await snapshot()).revision).toBe(0);
    expect(await store.proposals.listByChat((await store.conversations.listChats())[0]!.id)).toHaveLength(0);
    expect((await rpc("tools/list", undefined, session)).response.status).toBe(200);
    expect((await call(session, "designer_get_design_summary", { designId })).isError).not.toBe(true);
  });

  test("truly concurrent sessions stay isolated; concurrent writes and replays on one design are deterministic", async () => {
    const otherId = (await domain.designer.createDesign({ name: "Concurrent second" })).id;
    const [first, second, third] = await Promise.all([initialize(), initialize(), initialize()]);
    await Promise.all([call(first!, "designer_use_design", { designId }), call(second!, "designer_use_design", { designId: otherId }),
      call(third!, "designer_use_design", { designId })]);
    const isolated = await Promise.all([call(first!, "designer_place_components", placement("parallel_a", 2)),
      call(second!, "designer_place_components", placement("parallel_b", 1))]);
    expect(isolated.map((item) => item.data)).toMatchObject([{ status: "ok", appliedCount: 2, designId },
      { status: "ok", appliedCount: 1, designId: otherId }]);
    expect((await snapshot()).revision).toBe(2);
    expect((await snapshot(otherId)).revision).toBe(1);
    const shared = await Promise.all([call(first!, "designer_place_components", placement("shared", 1)),
      call(third!, "designer_place_components", placement("shared", 1)), call(first!, "designer_place_components", placement("shared", 1))]);
    const statuses = shared.map((item) => String(item.data.status));
    expect(statuses.filter((status) => status === "ok")).toHaveLength(2);
    expect(statuses.filter((status) => status === "already_applied")).toHaveLength(1);
    const revisions = shared.filter((item) => item.data.status === "ok")
      .flatMap((item) => (item.data.results as Array<{ revision: number }>).map((result) => result.revision)).sort();
    expect(revisions).toEqual([3, 4]);
    const final = await snapshot();
    expect(final.revision).toBe(4);
    expect(final.parts).toHaveLength(4);
    expect((await snapshot(otherId)).parts).toHaveLength(1);
    const chats = await store.conversations.listChats();
    const proposalsPerChat = await Promise.all(chats.map(async (chat) => (await store.proposals.listByChat(chat.id)).length));
    expect(proposalsPerChat.sort()).toEqual([1, 1, 2]);
  });

  test("an MCP write reaches the renderer through the canonical proposal presentation and designer history", async () => {
    const session = await initialize();
    await call(session, "designer_use_design", { designId });
    const placed = await call(session, "designer_place_components", placement("render", 2));
    const proposalId = String(placed.data.proposalId);
    const proposal = (await store.proposals.get(proposalId))!;
    expect(proposal.envelope.designId).toBe(designId);
    const outcome = await applier.getOutcome(`native:${proposalId}`);
    const presentation = { proposalId, envelope: proposal.envelope as unknown as ProposalPresentation["envelope"],
      outcome: outcome as ProposalPresentation["outcome"] };
    const projected = await snapshot();
    expect(committedChange(presentation)).toEqual({ designId, revision: projected.revision });
    expect(await domain.designer.getHistory(designId, UI_SESSION)).toMatchObject({ canUndo: true, undoDepth: 2 });
    expect(await domain.designer.undo(designId, UI_SESSION, projected.revision)).toMatchObject({ ok: true, revision: projected.revision + 1 });
    expect((await snapshot()).parts).toHaveLength(1);
  });

  test("dispose failure stays visible, revokes grants and permits one clean handler retry", async () => {
    const create = McpFramework.createMcpServerHandler;
    let failing = false;
    const factory = spyOn(McpFramework, "createMcpServerHandler").mockImplementation((options) => {
      const handler = create(options);
      return { ...handler, async dispose() {
        if (failing) throw new Error("dispose-fault");
        await handler.dispose();
      } };
    });
    try {
      const session = await initialize();
      await call(session, "designer_use_design", { designId });
      await call(session, "designer_place_components", placement("dispose", 1));
      const deletion = await call(session, "designer_propose_schematic_deletions", { action_id: `delete_dispose_${designId}`,
        title: "Delete C1", summary: "Remove C1", entities: [{ entityId: "C1", entityKind: "part" }] });
      const proposal = (await store.proposals.get(String(deletion.data.proposalId)))!;
      allowNativeSession({ store, policy, authorize: (item) => actors.canApprove(item) }, proposal);
      expect(policy.list(proposal.chatId)).toHaveLength(1);
      failing = true;
      settings.mcpAllowWrites = false;
      await expect(endpoint.fetch(new Request(url))).rejects.toThrow("dispose-fault");
      expect(actors.canApprove(proposal)).toBe(false);
      expect(policy.list(proposal.chatId)).toHaveLength(0);
      expect(factory).toHaveBeenCalledTimes(1);
      failing = false;
      const fresh = await initialize();
      expect(factory).toHaveBeenCalledTimes(2);
      expect((await rpc("tools/list", undefined, session)).response.status).toBe(404);
      await rpc("tools/list", undefined, fresh);
      expect(actors.sessions()).toHaveLength(1);
      failing = true;
      await expect(endpoint.close()).rejects.toThrow("dispose-fault");
      expect(actors.sessions()).toHaveLength(0);
    } finally { failing = false; factory.mockRestore(); }
  });

  test("concurrent close during disposal cannot rebuild or retain a second handler", async () => {
    const create = McpFramework.createMcpServerHandler;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const disposing = new Promise<void>((resolve) => { entered = resolve; });
    let delayed = false;
    const factory = spyOn(McpFramework, "createMcpServerHandler").mockImplementation((options) => {
      const handler = create(options);
      return { ...handler, async dispose() {
        if (delayed) { entered(); await gate; }
        await handler.dispose();
      } };
    });
    try {
      await initialize();
      delayed = true;
      settings.mcpAllowWrites = false;
      const rotating = endpoint.fetch(new Request(url));
      await disposing;
      const closing = endpoint.close();
      release();
      expect((await rotating).status).toBe(503);
      await closing;
      expect(factory).toHaveBeenCalledTimes(1);
      expect(actors.sessions()).toHaveLength(0);
    } finally { release(); factory.mockRestore(); }
  });

  describe("following a proposal", () => {
    async function stageDeletion(session: string, key: string) {
      await call(session, "designer_use_design", { designId });
      if (!(await snapshot()).parts.length) await call(session, "designer_place_components", placement(`for_${key}`));
      const staged = await call(session, "designer_propose_schematic_deletions", { action_id: `delete_${key}_${designId}`, title: "Delete C1",
        summary: "Remove C1", entities: [{ entityId: "C1", entityKind: "part" }] });
      expect(staged.data).toMatchObject({ status: "pending", nextStep: expect.stringContaining("assistant_await_proposal") });
      return String(staged.data.proposalId);
    }
    const apply = async (proposalId: string) => {
      await proposals.approve({ proposalId, actor: "user", decidedBy: "desktop" });
      return proposals.apply({ proposalId, operationId: `native:${proposalId}` });
    };

    test("await answers as soon as the user has applied it", async () => {
      const session = await initialize();
      const proposalId = await stageDeletion(session, "await");
      expect((await call(session, "assistant_get_proposal", { proposalId })).data)
        .toMatchObject({ ok: true, proposalStatus: "pending", designId, summary: expect.stringContaining("Waiting for the user") });
      expect((await call(session, "assistant_list_pending_proposals")).data)
        .toMatchObject({ total: 1, proposals: [{ proposalId, kind: "designer_schematic_deletions", risk: "destructive" }] });
      let settled = false;
      const waiting = call(session, "assistant_await_proposal", { proposalId }).finally(() => { settled = true; });
      await Bun.sleep(700);
      expect(settled).toBe(false);
      await apply(proposalId);
      const answer = await waiting;
      expect(answer.isError).not.toBe(true);
      expect(answer.data).toMatchObject({ ok: true, proposalStatus: "applied", decidedBy: "user", appliedCount: 1, summary: "Applied." });
      expect((await call(session, "assistant_list_pending_proposals")).data).toMatchObject({ total: 0, proposals: [] });
    });

    test("a rejection reaches the agent with the user's reason, and is no failed call", async () => {
      const session = await initialize();
      const proposalId = await stageDeletion(session, "reject");
      const waiting = call(session, "assistant_await_proposal", { proposalId });
      await proposals.reject({ proposalId, actor: "user", decidedBy: "desktop", reason: "Keep C1" });
      const answer = await waiting;
      expect(answer.isError).not.toBe(true);
      expect(answer.data).toMatchObject({ proposalStatus: "rejected", reason: "Keep C1", summary: expect.stringContaining("rejected it") });
    });

    test("the wait ends after its time, still pending", async () => {
      const session = await initialize();
      const proposalId = await stageDeletion(session, "timeout");
      const started = performance.now();
      const answer = await call(session, "assistant_await_proposal", { proposalId, timeoutSeconds: 1 });
      expect(performance.now() - started).toBeGreaterThan(950);
      expect(answer.data).toMatchObject({ ok: true, proposalStatus: "pending" });
      const tooLong = await call(session, "assistant_await_proposal", { proposalId, timeoutSeconds: 46 });
      expect(tooLong.isError).toBe(true);
    });

    test("a proposal that can no longer be applied says so at once instead of waiting", async () => {
      const session = await initialize();
      const proposalId = await stageDeletion(session, "outdated");
      await call(session, "designer_place_components", placement("meanwhile", 1));
      const started = performance.now();
      const answer = await call(session, "assistant_await_proposal", { proposalId });
      expect(performance.now() - started).toBeLessThan(3_000);
      expect(answer.data).toMatchObject({ proposalStatus: "pending", outdated: true, baseRevision: 2, summary: expect.stringContaining("revision 2, now 3") });
      const outcome = await apply(proposalId).catch((error: unknown) => error);
      expect(outcome).not.toMatchObject({ status: "applied" });
    });

    test("the session's next call does not queue behind a wait, also when the client has given the wait up", async () => {
      const session = await initialize();
      const proposalId = await stageDeletion(session, "abandoned");
      const abandoned = new AbortController();
      const waiting = fetch(url, { method: "POST", signal: abandoned.signal, headers: { authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": session,
        "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify({ jsonrpc: "2.0", id: 9_001, method: "tools/call",
        params: { name: "assistant_await_proposal", arguments: { proposalId } } }) }).then((response) => response.text(), () => "gone");
      await Bun.sleep(300);
      await rpc("tools/list", undefined, session);
      abandoned.abort();
      await waiting;
      const started = performance.now();
      expect((await call(session, "designer_get_design_summary")).isError).not.toBe(true);
      expect(performance.now() - started).toBeLessThan(3_000);

      const first = call(session, "assistant_await_proposal", { proposalId });
      await Bun.sleep(300);
      const listed = await rpc("tools/list", undefined, session);
      expect(listed.response.status).toBe(200);
      expect(await Promise.race([first, Bun.sleep(1_200).then(() => "still waiting")])).toBe("still waiting");
      const second = call(session, "designer_get_design_summary");
      expect((await first).data).toMatchObject({ ok: true, proposalStatus: "pending" });
      expect((await second).isError).not.toBe(true);
    });

    test("an approved proposal that was not applied says whether the user can still apply it", async () => {
      const session = await initialize();
      const proposalId = await stageDeletion(session, "approved");
      await proposals.approve({ proposalId, actor: "user", decidedBy: "desktop" });
      const open = await call(session, "assistant_await_proposal", { proposalId, timeoutSeconds: 1 });
      expect(open.data).toMatchObject({ proposalStatus: "approved", summary: expect.stringContaining("The user can apply it") });
      expect(open.data).not.toHaveProperty("settled");
      await call(session, "designer_place_components", placement("after_approval", 1));
      const started = performance.now();
      expect((await call(session, "assistant_await_proposal", { proposalId })).data)
        .toMatchObject({ proposalStatus: "approved", outdated: true, summary: expect.stringContaining("can no longer be applied") });
      expect(performance.now() - started).toBeLessThan(3_000);
    });

    test("a write that OpenPCB approved but never applied is not left to the user, who cannot see it", async () => {
      const session = await initialize();
      const proposalId = await stageDeletion(session, "policy");
      await proposals.approve({ proposalId, actor: "policy", policyId: "auto-non-destructive", decidedBy: "policy" });
      const started = performance.now();
      expect((await call(session, "assistant_await_proposal", { proposalId })).data)
        .toMatchObject({ proposalStatus: "approved", summary: expect.stringContaining("not completed. Read the design first") });
      expect(performance.now() - started).toBeLessThan(3_000);
    });

    test("a malformed action_id is refused at once instead of making a harmless edit wait for the user", async () => {
      const session = await initialize();
      await call(session, "designer_use_design", { designId });
      const refused = await call(session, "designer_place_components", { ...placement("unused", 1), action_id: "malformed" });
      expect(refused.isError).toBe(true);
      expect(String(refused.data.errorMessage)).toContain("Write <verb>_<key>, e.g. place_R1_1");
      expect((await snapshot()).parts).toHaveLength(0);
    });

    test("a design answers to its exact name while only one has it", async () => {
      const session = await initialize();
      expect((await call(session, "designer_use_design", { designId: "mcp REAL domain" })).data).toMatchObject({ pinnedDesignId: designId });
      expect((await call(session, "designer_place_components", { ...placement("by_name", 1), designId: "MCP real domain" })).data).toMatchObject({ status: "ok", designId });
      const twin = await domain.designer.createDesign({ name: "MCP real domain" });
      const both = await call(session, "designer_get_design_summary", { designId: "MCP real domain" });
      expect(both.data).toMatchObject({ errorCode: "DESIGN_TARGET_AMBIGUOUS" });
      expect((both.data.candidates as Array<{ designId: string }>).map((item) => item.designId).sort()).toEqual([designId, twin.id].sort());
    });

    test("a pending proposal whose design was deleted says that it cannot be applied", async () => {
      const session = await initialize();
      const proposalId = await stageDeletion(session, "gone");
      await deleteDesign(designId);
      expect((await call(session, "assistant_await_proposal", { proposalId })).data)
        .toMatchObject({ proposalStatus: "pending", outdated: true, summary: expect.stringContaining("design was deleted") });
    });

    test("another session's proposal is unknown, also when it names the id", async () => {
      const owner = await initialize();
      const other = await initialize();
      const proposalId = await stageDeletion(owner, "foreign");
      for (const name of ["assistant_get_proposal", "assistant_await_proposal"]) {
        const answer = await call(other, name, { proposalId });
        expect(answer.isError).toBe(true);
        expect(answer.data).toMatchObject({ errorCode: "PROPOSAL_NOT_FOUND" });
        expect(JSON.stringify(answer.data)).not.toContain("designer_schematic_deletions");
      }
      expect((await call(other, "assistant_list_pending_proposals")).data).toMatchObject({ total: 0 });
    });

    test("ending the session ends its wait", async () => {
      const session = await initialize();
      const proposalId = await stageDeletion(session, "ended");
      const chatId = (await store.proposals.get(proposalId))!.chatId;
      const waiting = call(session, "assistant_await_proposal", { proposalId }).catch((error: unknown) => error);
      await Bun.sleep(300);
      const started = performance.now();
      await endpoint.closeChat(chatId);
      await waiting;
      expect(performance.now() - started).toBeLessThan(3_000);
      const reads = spyOn(store.proposals, "get");
      await Bun.sleep(1_200);
      expect(reads.mock.calls.length).toBeLessThanOrEqual(1);
      reads.mockRestore();
      expect((await store.proposals.get(proposalId))!.status).toBe("pending");
    });
  });
});
