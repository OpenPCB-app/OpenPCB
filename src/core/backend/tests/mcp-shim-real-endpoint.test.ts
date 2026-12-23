/**
 * The stdio bridge against the app's own MCP endpoint and a real designer
 * database. `electron/tests/mcp-shim-bridge.test.ts` covers the transport cases.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteAssistantStore } from "agentkit/adapters-sqlite";
import { ProposalService, SessionWritePolicy, defaultClock, defaultIds } from "agentkit/host";
import { McpBridge } from "../../../../electron/src/mcp-shim/bridge";
import { defaultDiscoveryEnv } from "../../../../electron/src/mcp-shim/portfile";
import type { JsonRpcMessage } from "../../../../electron/src/mcp-shim/sse";
import { createNativeMcpEndpoint } from "../../../modules/assistant/backend/agentkit/native-mcp";
import { NativeMcpActors } from "../../../modules/assistant/backend/agentkit/native-mcp-actors";
import { createNativeMcpProposalApplier } from "../../../modules/assistant/backend/agentkit/native-mcp-applier";
import { setActiveDesignId } from "../../../modules/designer/backend/active-design";
import { createDesignerStore } from "../../../modules/designer/backend/store";
import { createModuleDb } from "../db/module-db-factory";
import { isolatedDomain, type ParityDomain } from "./fixtures/assistant-parity/domain";

let domain: ParityDomain;
let store: SqliteAssistantStore;
let directory: string;
let bridge: McpBridge;
let sent: JsonRpcMessage[];
let settings: { mcpEnabled: boolean; mcpAllowWrites: boolean };
let stopApp: () => Promise<void>;
let launches = 0;
let requestId = 0;

/** One app launch: a fresh token, port and set of live actors over the same databases. */
function launchApp(): void {
  const token = `real-endpoint-token-${++launches}`;
  const actors = new NativeMcpActors(() => settings);
  const policy = new SessionWritePolicy();
  const applier = createNativeMcpProposalApplier({ context: domain.ctx, store, actors, contextResolver: domain.contextResolver });
  const proposals = new ProposalService({ store, applier, policy, clock: defaultClock, ids: defaultIds });
  const endpoint = createNativeMcpEndpoint({ context: domain.ctx, host: { store, proposals, policy }, actors,
    contextStore: domain.contextStore, contextResolver: domain.contextResolver, getSettings: () => settings, getToken: () => token });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => endpoint.fetch(request) });
  writeFileSync(join(directory, "mcp.json"), JSON.stringify({ version: 1, url: `http://127.0.0.1:${server.port}/mcp`,
    port: server.port, token, pid: process.pid, appVersion: "test" }));
  stopApp = async () => {
    await endpoint.close();
    await server.stop(true);
  };
}

async function request(method: string, params?: Record<string, unknown>): Promise<JsonRpcMessage> {
  const id = ++requestId;
  await bridge.handleClientMessage({ jsonrpc: "2.0", id, method, params });
  return sent.find((message) => message.id === id)!;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> {
  const { result, error } = await request("tools/call", { name, arguments: args });
  const { isError, content } = (result ?? {}) as { isError?: boolean; content?: Array<{ text: string }> };
  return { isError: isError === true || Boolean(error), text: content?.map((item) => item.text).join("\n") ?? error?.message ?? "" };
}

const place = (key: string, designId: string) => ({ action_id: `place_${key}_${designId}`, components: [{ componentId: domain.componentId, quantity: 1 }] });
const partsOf = async (designId: string) => (await domain.designer.getSchematicProjection(designId))!.parts.length;

beforeEach(async () => {
  domain = await isolatedDomain();
  store = new SqliteAssistantStore(`${domain.dbPath}.bridge-agentkit`);
  directory = mkdtempSync(join(tmpdir(), "openpcb-real-bridge-"));
  settings = { mcpEnabled: true, mcpAllowWrites: true };
  sent = [];
  launchApp();
  bridge = new McpBridge({ discovery: { ...defaultDiscoveryEnv(), env: { OPENPCB_MCP_PORTFILE: join(directory, "mcp.json") } },
    send: (message) => sent.push(message), pingMs: 0 });
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Claude Code", version: "2" } });
  await bridge.handleClientMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
  await request("tools/list");
});
afterEach(async () => {
  setActiveDesignId(null);
  await bridge.close();
  await stopApp();
  store.close();
  await domain.close();
  rmSync(directory, { recursive: true, force: true });
});

test("after an app restart, a write still lands on the pinned design, not on the one the UI shows", async () => {
  const pinned = (await domain.designer.createDesign({ name: "Pinned" })).id;
  const shown = (await domain.designer.createDesign({ name: "Shown in the UI" })).id;
  expect((await call("designer_use_design", { designId: pinned })).isError).toBe(false);
  expect((await call("designer_place_components", place("before_restart", pinned))).isError).toBe(false);
  await stopApp();
  launchApp();
  setActiveDesignId(shown);
  expect((await call("designer_place_components", place("after_restart", pinned))).isError).toBe(false);
  expect([await partsOf(pinned), await partsOf(shown)]).toEqual([2, 0]);
});

test("without a pin, a write after a settings change is refused instead of following the UI", async () => {
  const worked = (await domain.designer.createDesign({ name: "Worked on" })).id;
  const shown = (await domain.designer.createDesign({ name: "Shown in the UI" })).id;
  setActiveDesignId(worked);
  expect((await call("designer_place_components", place("unpinned", worked))).isError).toBe(false);
  settings = { ...settings, mcpAllowWrites: false };
  await bridge.tick();
  settings = { ...settings, mcpAllowWrites: true };
  await bridge.tick();
  setActiveDesignId(shown);
  const refused = await call("designer_place_components", place("unpinned_again", worked));
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain("Choose the design again");
  // The app reports a search without a match as a success, and reads "" as "no design named".
  expect((await call("designer_resolve_design", { query: "zzzz nothing" })).isError).toBe(false);
  for (const designId of [undefined, ""]) {
    expect((await call("designer_place_components", { ...place("still_unpinned", worked), designId })).text).toContain("Choose the design again");
  }
  expect([await partsOf(worked), await partsOf(shown)]).toEqual([1, 0]);
});

test("a pin whose design is gone stays lost, even after work on another design", async () => {
  const pinned = (await domain.designer.createDesign({ name: "Pinned" })).id;
  const other = (await domain.designer.createDesign({ name: "Other" })).id;
  await call("designer_use_design", { designId: pinned });
  await createDesignerStore({ ...domain.ctx, moduleId: "designer", db: createModuleDb("designer") }).deleteDesign(pinned);
  await stopApp();
  launchApp();
  setActiveDesignId(other);
  expect((await call("designer_run_erc", { designId: other })).isError).toBe(false);
  expect((await call("designer_place_components", place("lost_pin", other))).text).toContain("Choose the design again");
  expect(await partsOf(other)).toBe(0);
});

test("switching writes off reaches the client, and status checks create no chats", async () => {
  settings = { ...settings, mcpAllowWrites: false };
  await bridge.tick();
  await Promise.resolve();
  expect(sent.some((message) => message.method === "notifications/tools/list_changed")).toBe(true);
  expect((await call("designer_create_design", { name: "x", action_id: "x" })).text).toContain("Allow writes");
  settings = { ...settings, mcpEnabled: false };
  await bridge.tick();
  const chats = (await store.conversations.listChats()).length;
  for (let round = 0; round < 3; round += 1) await bridge.tick();
  settings = { mcpEnabled: true, mcpAllowWrites: true };
  for (let round = 0; round < 3; round += 1) await bridge.tick();
  expect(await store.conversations.listChats()).toHaveLength(chats);
  expect((await call("designer_list_designs")).isError).toBe(false);
});
