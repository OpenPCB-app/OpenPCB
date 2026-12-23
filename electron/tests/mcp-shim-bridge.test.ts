import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMcpServerHandler, type McpServerHandler, type McpToolSource } from "agentkit/mcp-server";
import { McpBridge, type BridgeOptions } from "../src/mcp-shim/bridge";
import { BRIDGE_INSTRUCTIONS, OFFLINE_NOTICE } from "../src/mcp-shim/instructions";
import { defaultDiscoveryEnv, discoverPortfile, PORTFILE_NAME, SUPPORTED_PORTFILE_VERSION } from "../src/mcp-shim/portfile";
import { readJsonRpcSse, type JsonRpcMessage } from "../src/mcp-shim/sse";

const TOKEN_A = "bridge-test-token-a";
const TOKEN_B = "bridge-test-token-b";

/**
 * The real AgentKit handler behind OpenPCB's two outer rules: 503 while MCP is
 * off, and a new handler (so no old session) whenever a setting or token changes.
 */
class FakeApp {
  enabled = true;
  writes = true;
  sessions = 0;
  closedSessions = 0;
  calls: Array<{ session: string; name: string; args: Record<string, unknown> }> = [];
  designs = new Set(["A", "B"]);
  gate: Promise<void> | null = null;
  requests: Array<{ http: string; rpc?: string; session: string | null }> = [];
  private handler: McpServerHandler | null = null;
  private server: ReturnType<typeof Bun.serve> | null = null;

  constructor(readonly token: string, private readonly idleTtlMs?: number) {}

  start(port = 0): number {
    this.server = Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 60, fetch: (request) => this.fetch(request) });
    return this.server.port!;
  }

  async stop(): Promise<void> {
    await this.handler?.dispose();
    this.handler = null;
    await this.server?.stop(true);
    this.server = null;
  }

  async change(settings: { enabled?: boolean; writes?: boolean }): Promise<void> {
    Object.assign(this, settings);
    await this.handler?.dispose();
    this.handler = null;
  }

  private async fetch(request: Request): Promise<Response> {
    const body = request.method === "POST" ? await request.clone().json() as { method?: string } : undefined;
    this.requests.push({ http: request.method, rpc: body?.method, session: request.headers.get("mcp-session-id") });
    if (!this.enabled) {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "MCP is off. See Settings." } }, { status: 503 });
    }
    this.handler ??= this.build();
    return this.handler.fetch(request);
  }

  private build(): McpServerHandler {
    const definition = (name: string, effect: "read" | "write", design: boolean) => ({
      namespace: "openpcb",
      definition: { name, version: "1", description: name, effect, capability: "designer.read",
        inputSchema: { type: "object", properties: design ? { designId: { type: ["string", "null"] } } : {} } },
    });
    const entries = [definition("designer_list_designs", "read", false), definition("designer_run_erc", "read", true),
      definition("designer_use_design", "read", true), definition("designer_create_design", "write", false),
      definition("compile_circuit", "write", true)];
    const source = {
      catalog: { listTools: async () => entries },
      execute: async (name: string, input: unknown, scope?: { actorId?: string }) => {
        const args = input as Record<string, unknown>;
        this.calls.push({ session: scope?.actorId ?? "", name, args });
        if (this.gate) await this.gate;
        const ok = typeof args.designId !== "string" || this.designs.has(args.designId);
        return { ok, summary: ok ? "done" : "no such design", data: { ok, name } };
      },
      closeSession: async () => { this.closedSessions += 1; },
    } as unknown as McpToolSource;
    return createMcpServerHandler({ tools: source, auth: { bearerToken: this.token }, writesEnabled: this.writes,
      ...(this.idleTtlMs === undefined ? {} : { sessionIdleTtlMs: this.idleTtlMs }),
      sessionScope: () => { this.sessions += 1; return {}; } });
  }
}

let directory: string;
let apps: FakeApp[];
let bridges: McpBridge[];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "openpcb-bridge-"));
  apps = [];
  bridges = [];
});
afterEach(async () => {
  for (const bridge of bridges) await bridge.close();
  for (const app of apps) await app.stop();
  rmSync(directory, { recursive: true, force: true });
});

const portfilePath = () => join(directory, PORTFILE_NAME);
const discovery = () => ({ ...defaultDiscoveryEnv(), env: { OPENPCB_MCP_PORTFILE: portfilePath() } });

function announce(port: number, token: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(portfilePath(), JSON.stringify({ version: SUPPORTED_PORTFILE_VERSION, url: `http://127.0.0.1:${port}/mcp`,
    port, token, pid: process.pid, appVersion: "test", ...extra }));
}

function launch(token = TOKEN_A, idleTtlMs?: number): FakeApp {
  const app = new FakeApp(token, idleTtlMs);
  apps.push(app);
  announce(app.start(), token);
  return app;
}

async function quit(app: FakeApp): Promise<void> {
  rmSync(portfilePath(), { force: true });
  await app.stop();
}

function connect(options: Partial<BridgeOptions> = {}) {
  const sent: JsonRpcMessage[] = [];
  const bridge = new McpBridge({ discovery: discovery(), send: (message) => sent.push(message), pingMs: 0, ...options });
  bridges.push(bridge);
  let id = 0;
  const request = async (method: string, params?: Record<string, unknown>) => {
    const requestId = ++id;
    await bridge.handleClientMessage({ jsonrpc: "2.0", id: requestId, method, params });
    const answers = sent.filter((message) => message.id === requestId);
    expect(answers).toHaveLength(1);
    return answers[0]!;
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const answer = await request("tools/call", { name, arguments: args });
    const result = answer.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined;
    return { answer, isError: result?.isError === true, text: result?.content?.map((item) => item.text).join("\n") ?? "" };
  };
  const toolNames = async () => ((await request("tools/list")).result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);
  const open = async (protocolVersion = "2025-06-18") => {
    const answer = await request("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "Claude Code", version: "2" } });
    await bridge.handleClientMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
    return answer.result as { protocolVersion: string; instructions: string; serverInfo: { name: string }; capabilities: Record<string, unknown> };
  };
  const changes = async () => {
    await Promise.resolve();
    return sent.filter((message) => message.method === "notifications/tools/list_changed").length;
  };
  return { bridge, sent, request, call, toolNames, open, changes };
}

describe("without the app", () => {
  test("the client registers the server, and every request gets a readable answer", async () => {
    const client = connect();
    const opened = await client.open();
    expect(opened.instructions).toStartWith(OFFLINE_NOTICE);
    expect(opened.capabilities).toEqual({ tools: { listChanged: true }, prompts: { listChanged: true }, resources: { listChanged: true } });
    expect(await client.toolNames()).toEqual([]);
    expect((await client.request("prompts/list")).result).toEqual({ prompts: [] });
    expect((await client.request("ping")).result).toEqual({});
    expect((await client.request("server/discover")).error?.code).toBe(-32601);
    expect((await client.request("resources/read", { uri: "openpcb://x" })).error?.message).toContain("not running");
    const call = await client.call("designer_list_designs");
    expect(call.isError).toBe(true);
    expect(call.text).toContain("not running");
  });

  test("a late start is announced once, and calls then work without a reconnect", async () => {
    const client = connect();
    await client.open();
    await client.bridge.tick();
    expect(await client.changes()).toBe(0);
    launch();
    await client.bridge.tick();
    expect(await client.changes()).toBe(1);
    expect(await client.toolNames()).toContain("compile_circuit");
    expect((await client.call("designer_list_designs")).isError).toBe(false);
    await client.bridge.tick();
    expect(await client.changes()).toBe(1);
  });

  test("the last known tools stay listed after the app quits and for the next bridge", async () => {
    const app = launch();
    const client = connect();
    await client.open();
    const names = await client.toolNames();
    await quit(app);
    expect(await client.toolNames()).toEqual(names);
    const next = connect();
    await next.open();
    expect(await next.toolNames()).toEqual(names);
  });

  test("an app that hangs does not hold up its error forever", async () => {
    const hang = ((_url: string, init?: RequestInit) => new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    })) as unknown as typeof fetch;
    const app = launch();
    let hung = false;
    const client = connect({ callTimeoutMs: 30, fetchImpl: ((url: string, init?: RequestInit) =>
      hung ? hang(url, init) : fetch(url, init)) as unknown as typeof fetch });
    await client.open();
    hung = true;
    const call = await client.call("compile_circuit", { designId: "A" });
    expect(call.isError).toBe(true);
    expect(call.text).toContain("may have been applied");
    expect(app.calls).toHaveLength(0);
  });
});

describe("the session with the app", () => {
  test("is opened once, is initialized at a version AgentKit supports, and is reused", async () => {
    const app = launch();
    const client = connect();
    expect((await client.open("1999-01-01")).protocolVersion).toBe("2025-11-25");
    await Promise.all([client.toolNames(), client.bridge.tick()]);
    await client.call("designer_list_designs");
    expect(app.sessions).toBe(1);
    expect(app.requests.slice(0, 2).map((entry) => entry.rpc)).toEqual(["initialize", "notifications/initialized"]);
  });

  test("parallel first requests share one session", async () => {
    const app = launch();
    const client = connect();
    const send = (id: number) => client.bridge.handleClientMessage({ jsonrpc: "2.0", id, method: "tools/list" });
    await Promise.all([send(101), send(102), send(103)]);
    expect(client.sent.filter((message) => message.result).map((message) => message.id).sort()).toEqual([101, 102, 103]);
    expect(app.sessions).toBe(1);
  });

  test("survives a restart on a new port with a new token, and restores the pin before the call", async () => {
    const first = launch();
    const client = connect();
    await client.open();
    await client.toolNames();
    await client.call("designer_use_design", { designId: "A" });
    await quit(first);
    const second = launch(TOKEN_B);
    expect((await client.call("compile_circuit")).isError).toBe(false);
    expect(second.calls.map(({ name, args }) => [name, args])).toEqual([["designer_use_design", { designId: "A" }], ["compile_circuit", {}]]);
    expect(first.calls.map((entry) => entry.name)).toEqual(["designer_use_design"]);
  });

  test("survives a restart on the same port", async () => {
    const first = new FakeApp(TOKEN_A);
    apps.push(first);
    const port = first.start();
    announce(port, TOKEN_A);
    const client = connect();
    await client.open();
    await first.stop();
    const second = new FakeApp(TOKEN_B);
    apps.push(second);
    second.start(port);
    announce(port, TOKEN_B);
    expect((await client.call("designer_list_designs")).isError).toBe(false);
    expect(second.sessions).toBe(1);
  });

  test("an expired session is replaced without an error", async () => {
    const app = launch(TOKEN_A, 20);
    const client = connect();
    await client.open();
    await Bun.sleep(60);
    expect((await client.call("designer_list_designs")).isError).toBe(false);
    expect(app.sessions).toBe(2);
    expect(app.calls).toHaveLength(1);
  });

  test("a writes toggle is noticed by the ping, announced, and changes the list", async () => {
    const app = launch();
    const client = connect();
    await client.open();
    expect(await client.toolNames()).toContain("compile_circuit");
    await app.change({ writes: false });
    await client.bridge.tick();
    expect(await client.changes()).toBe(1);
    const refused = await client.call("compile_circuit", { designId: "A" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Allow writes");
    expect(await client.toolNames()).not.toContain("compile_circuit");
    expect(app.calls).toHaveLength(0);
  });

  test("switching MCP off and on is explained, announced, and opens no session by itself", async () => {
    const app = launch();
    const client = connect();
    await client.open();
    await app.change({ enabled: false });
    expect((await client.call("designer_list_designs")).text).toContain("Settings");
    expect(await client.changes()).toBe(1);
    await client.bridge.tick();
    expect(await client.changes()).toBe(1);
    await app.change({ enabled: true });
    await client.bridge.tick();
    expect(await client.changes()).toBe(2);
    expect(app.sessions).toBe(1);
    expect((await client.call("designer_list_designs")).isError).toBe(false);
  });

  test("closing the bridge ends the session, and a dead app does not delay it", async () => {
    const app = launch();
    const client = connect();
    await client.open();
    await client.bridge.close();
    expect(app.closedSessions).toBe(1);
    const orphan = connect();
    await orphan.open();
    await quit(app);
    const started = performance.now();
    await orphan.bridge.close();
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});

describe("design safety", () => {
  test("a call the app may have started is reported, never sent again", async () => {
    const app = launch();
    const client = connect();
    await client.open();
    await client.toolNames();
    let release = () => {};
    app.gate = new Promise((done) => { release = done; });
    const pending = client.call("compile_circuit", { designId: "A" });
    while (app.calls.length === 0) await Bun.sleep(5);
    const restarted = quit(app).then(() => launch(TOKEN_B));
    const result = await pending;
    release();
    const second = await restarted;
    expect(result.isError).toBe(true);
    expect(result.text).toContain("may or may not have been applied");
    await client.toolNames();
    expect(app.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
  });

  test("a connection cut after the request was sent is not retried either", async () => {
    const app = launch();
    let cut = false;
    let posts = 0;
    const client = connect({ fetchImpl: (async (url: string, init?: RequestInit) => {
      if (cut && String(init?.body).includes("tools/call")) {
        posts += 1;
        await fetch(url, init);
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
      }
      return fetch(url, init);
    }) as unknown as typeof fetch });
    await client.open();
    cut = true;
    expect((await client.call("compile_circuit", { designId: "A" })).text).toContain("may or may not");
    expect(posts).toBe(1);
    expect(app.calls).toHaveLength(1);
  });

  test("after a reset without a pin, a call that names no design is refused until one is chosen", async () => {
    const app = launch();
    const client = connect();
    await client.open();
    await client.toolNames();
    await client.call("designer_run_erc", { designId: "A" });
    await app.change({});
    const refused = await client.call("compile_circuit");
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Choose the design again");
    expect(app.calls).toHaveLength(1);
    expect((await client.call("designer_list_designs")).isError).toBe(false);
    expect((await client.call("compile_circuit", { designId: "A" })).isError).toBe(false);
    expect((await client.call("compile_circuit")).isError).toBe(false);
  });

  test("a pinned design that was deleted meanwhile is not replaced by another", async () => {
    const app = launch();
    const client = connect();
    await client.open();
    await client.toolNames();
    await client.call("designer_use_design", { designId: "A" });
    app.designs.delete("A");
    await app.change({});
    expect((await client.call("compile_circuit")).text).toContain("Choose the design again");
    expect(app.calls.filter((entry) => entry.name === "compile_circuit")).toHaveLength(0);
    await client.call("designer_use_design", { designId: "B" });
    expect((await client.call("compile_circuit")).isError).toBe(false);
  });

  test("an old pin is not restored over a design created since", async () => {
    const app = launch();
    const client = connect();
    await client.open();
    await client.toolNames();
    await client.call("designer_use_design", { designId: "A" });
    await client.call("designer_create_design");
    await app.change({});
    expect((await client.call("compile_circuit")).text).toContain("Choose the design again");
    expect(app.calls.filter((entry) => entry.name === "designer_use_design")).toHaveLength(1);
  });

  test("an interrupted choice of design leaves no design chosen", async () => {
    const app = launch();
    const client = connect();
    await client.open();
    await client.toolNames();
    await client.call("designer_use_design", { designId: "A" });
    let release = () => {};
    app.gate = new Promise((done) => { release = done; });
    const pending = client.call("designer_use_design", { designId: "B" });
    while (app.calls.length < 2) await Bun.sleep(5);
    await app.change({});
    expect((await pending).isError).toBe(true);
    release();
    app.gate = null;
    expect((await client.call("compile_circuit")).text).toContain("Choose the design again");
  });

  test("a cancelled request gets no answer, and the next one works", async () => {
    const app = launch();
    const client = connect();
    await client.open();
    let release = () => {};
    app.gate = new Promise((done) => { release = done; });
    const pending = client.bridge.handleClientMessage({ jsonrpc: "2.0", id: 77, method: "tools/call",
      params: { name: "designer_run_erc", arguments: { designId: "A" } } });
    while (app.calls.length === 0) await Bun.sleep(5);
    await client.bridge.handleClientMessage({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 77 } });
    await pending;
    expect(client.sent.some((message) => message.id === 77)).toBe(false);
    expect(app.requests.some((entry) => entry.rpc === "notifications/cancelled")).toBe(true);
    release();
    app.gate = null;
    expect((await client.call("designer_list_designs")).isError).toBe(false);
  });
});

describe("the process", () => {
  /** Node, because that is what Electron's ELECTRON_RUN_AS_NODE gives the packaged bridge. */
  test("under Node: starts without the app, follows a restart, and exits when stdin closes", async () => {
    const built = await Bun.build({ entrypoints: [resolve(import.meta.dir, "../src/mcp-shim/index.ts")], target: "node", format: "cjs" });
    expect(built.success).toBe(true);
    const script = join(directory, "shim.cjs");
    writeFileSync(script, await built.outputs[0]!.text());
    const child = Bun.spawn(["node", script], { stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, OPENPCB_MCP_PORTFILE: portfilePath() } });
    try {
      const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
      let buffered = "";
      const answerTo = async (id: number): Promise<JsonRpcMessage> => {
        for (;;) {
          const end = buffered.indexOf("\n");
          if (end >= 0) {
            const message = JSON.parse(buffered.slice(0, end)) as JsonRpcMessage;
            buffered = buffered.slice(end + 1);
            if (message.id === id) return message;
            continue;
          }
          const { value, done } = await lines.read();
          if (done) throw new Error(`bridge exited: ${await new Response(child.stderr).text()}`);
          buffered += value;
        }
      };
      const ask = (id: number, method: string, params?: Record<string, unknown>) => {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        child.stdin.flush();
        return answerTo(id);
      };
      const list = { name: "designer_list_designs", arguments: {} };
      const opened = await ask(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } });
      expect((opened.result as { instructions: string }).instructions).toStartWith(OFFLINE_NOTICE);
      const first = launch();
      expect(JSON.stringify(await ask(2, "tools/call", list))).toContain("done");
      // The endpoint is gone but its portfile is not: a crash.
      await first.stop();
      expect(JSON.stringify(await ask(3, "tools/call", list))).toContain("not running");
      const second = launch(TOKEN_B);
      expect(JSON.stringify(await ask(4, "tools/call", list))).toContain("done");
      child.stdin.end();
      expect(await child.exited).toBe(0);
      expect(second.closedSessions).toBe(1);
    } finally {
      child.kill();
    }
  }, 30_000);
});

describe("discovery", () => {
  test("a portfile of a dead process, a newer format or half a file is not used", () => {
    const find = (processAlive = true) => discoverPortfile({ ...discovery(), processAlive: () => processAlive });
    announce(1, TOKEN_A);
    expect(find().ok).toBe(true);
    expect(find(false)).toMatchObject({ ok: false, reason: "not-running" });
    announce(1, TOKEN_A, { version: SUPPORTED_PORTFILE_VERSION + 1 });
    expect(find()).toMatchObject({ ok: false, reason: "incompatible" });
    writeFileSync(portfilePath(), '{"version":1,"url":"http://127');
    expect(find()).toMatchObject({ ok: false, reason: "not-running" });
  });
});

describe("instructions", () => {
  test("fit into Claude Code's limit and name only tools that exist", () => {
    expect((OFFLINE_NOTICE + BRIDGE_INSTRUCTIONS).length).toBeLessThanOrEqual(2_000);
    const catalog = JSON.parse(readFileSync(resolve(import.meta.dir,
      "../../src/core/backend/tests/fixtures/assistant-parity/catalog.current.json"), "utf8")) as {
      data: { mcpWithWrites: { tools: Array<{ name: string }> } } };
    const known = new Set(catalog.data.mcpWithWrites.tools.map((tool) => tool.name));
    const named = BRIDGE_INSTRUCTIONS.match(/\b(?:designer|library|compile|assistant|knowledge)_\w+/g) ?? [];
    expect(named.length).toBeGreaterThan(4);
    expect(named.filter((name) => !known.has(name))).toEqual([]);
  });
});

describe("SSE framing", () => {
  const answer = { jsonrpc: "2.0", id: 1, result: { text: "Ω 100 µF 🔌" } };
  const progress = { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } };
  for (const [label, eol] of [["LF", "\n"], ["CRLF", "\r\n"], ["CR", "\r"]] as const) {
    test(`${label}: every split of the bytes gives the same answer`, async () => {
      const text = [": hello", "", `data: ${JSON.stringify(progress)}`, "", "data: {broken", "", "event: message",
        `data: ${JSON.stringify(answer)}`].join(eol);
      const bytes = new TextEncoder().encode(text);
      for (let cut = 0; cut <= bytes.length; cut += 1) {
        const seen: JsonRpcMessage[] = [];
        const body = new ReadableStream<Uint8Array>({ start(controller) {
          controller.enqueue(bytes.slice(0, cut));
          controller.enqueue(bytes.slice(cut));
          controller.close();
        } });
        expect(await readJsonRpcSse(body, 1, (message) => seen.push(message))).toEqual(answer as JsonRpcMessage);
        expect(seen).toEqual([progress as JsonRpcMessage]);
      }
    });
  }
});
