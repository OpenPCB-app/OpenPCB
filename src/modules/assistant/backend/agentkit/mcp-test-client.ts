import { SqliteAssistantStore } from "agentkit/adapters-sqlite";
import { ProposalService, SessionWritePolicy, defaultClock, defaultIds } from "agentkit/host";
import { isolatedDomain } from "../../../../core/backend/tests/fixtures/assistant-parity/domain";
import { createNativeMcpEndpoint } from "./native-mcp";
import { NativeMcpActors } from "./native-mcp-actors";
import { createNativeMcpProposalApplier } from "./native-mcp-applier";

const TOKEN = "mcp-test-client-token";

/** One MCP session over the real endpoint, domain and database; for tests of what an agent can do. */
export async function mcpTestClient() {
  const domain = await isolatedDomain();
  const store = new SqliteAssistantStore(`${domain.dbPath}.mcp-agentkit`);
  await domain.contextResolver.connectChats(store);
  const settings = { mcpEnabled: true, mcpAllowWrites: true };
  const actors = new NativeMcpActors(() => settings);
  const policy = new SessionWritePolicy();
  const applier = createNativeMcpProposalApplier({ context: domain.ctx, store, actors, contextResolver: domain.contextResolver });
  const proposals = new ProposalService({ store, applier, policy, clock: defaultClock, ids: defaultIds });
  const endpoint = createNativeMcpEndpoint({ context: domain.ctx, host: { store, proposals, policy }, actors,
    contextStore: domain.contextStore, contextResolver: domain.contextResolver, getSettings: () => settings, getToken: () => TOKEN });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 120, fetch: (request) => endpoint.fetch(request) });
  let sequence = 0;
  let sessionId: string | null = null;

  async function rpc(method: string, params?: unknown) {
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json", accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", ...(method.startsWith("notifications/") ? {} : { id: ++sequence }), method, ...(params === undefined ? {} : { params }) }) });
    sessionId ??= response.headers.get("mcp-session-id");
    const text = await response.text();
    const body = response.headers.get("content-type")?.includes("text/event-stream") ? text.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim() : text;
    return body ? JSON.parse(body) as { result?: unknown; error?: { message: string } } : {};
  }

  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  await rpc("notifications/initialized");
  return {
    domain, proposals, actors, store, settings, rpc,
    async call(name: string, args: Record<string, unknown> = {}) {
      const reply = await rpc("tools/call", { name, arguments: args });
      if (reply.error) throw new Error(`${name}: ${reply.error.message}`);
      const { content, isError } = reply.result as { content: Array<{ type: string; text?: string }>; isError?: boolean };
      const json = content.map((item) => item.text).findLast((text) => text?.startsWith("{"));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a test reads whatever the tool answered
      return { isError: isError === true, content, data: (json ? JSON.parse(json) : {}) as Record<string, any> };
    },
    async close() { await endpoint.close(); server.stop(true); store.close(); await domain.close(); },
  };
}
