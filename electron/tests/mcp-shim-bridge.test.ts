import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMcpServerHandler, type McpServerHandler, type McpToolSource } from "agentkit/mcp-server";
import { McpBridge, type BridgeOptions } from "../src/mcp-shim/bridge";
import { BRIDGE_INSTRUCTIONS, OFFLINE_NOTICE } from "../src/mcp-shim/instructions";
import { defaultDiscoveryEnv, discoverPortfile, PORTFILE_NAME, SUPPORTED_PORTFILE_VERSION } from "../src/mcp-shim/portfile";
import { LineReader } from "../src/mcp-shim/stdio";
import { readJsonRpcSse, type JsonRpcMessage } from "../src/mcp-shim/sse";
import { imageField, withImages, type McpImages } from "../../src/modules/assistant/backend/agentkit/native-mcp-images";

const PICTURE = new Uint8Array(300_000).map((_value, index) => index % 251);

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
  private readonly images: McpImages = new Map();
  requests: Array<{ http: string; rpc?: string; session: string | null; signal: AbortSignal }> = [];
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
    this.requests.push({ http: request.method, rpc: body?.method, session: request.headers.get("mcp-session-id"), signal: request.signal });
    if (!this.enabled) {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "MCP is off. See Settings." } }, { status: 503 });
    }
    this.handler ??= this.build();
    return withImages(await this.handler.fetch(request), this.images);
  }

  private build(): McpServerHandler {
    const definition = (name: string, effect: "read" | "write", design: boolean) => ({
      namespace: "openpcb",
      definition: { name, version: "1", description: name, effect, capability: "designer.read",
        inputSchema: { type: "object", properties: design ? { designId: { type: ["string", "null"] } } : {} } },
    });
    const entries = [definition("designer_list_designs", "read", false), definition("designer_run_erc", "read", true),
      definition("designer_use_design", "read", true), definition("designer_resolve_design", "read", false), definition("designer_create_design", "write", false),
      definition("compile_circuit", "write", true), definition("pcb_render", "read", true)];
    const source = {
      catalog: { listTools: async () => entries },
      execute: async (name: string, input: unknown, scope?: { actorId?: string }) => {
        const args = input as Record<string, unknown>;
        this.calls.push({ session: scope?.actorId ?? "", name, args });
        if (this.gate) await this.gate;
        const ok = typeof args.designId !== "string" || this.designs.has(args.designId);
        return { ok, summary: ok ? "done" : "no such design", data: { ok, name, ...(name === "pcb_render" ? imageField(this.images, PICTURE) : {}) } };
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

  test("a picture reaches the client whole, as an image and not as text", async () => {
    launch();
    const client = connect();
    await client.open();
    const { answer } = await client.call("pcb_render");
    const content = (answer.result as { content: Array<{ type: string; text?: string; data?: string; mimeType?: string; _meta?: unknown }> }).content;
    expect(content.map((block) => block.type)).toEqual(["text", "text", "image"]);
    expect(content[1]!.text).not.toContain("image_block");
    expect(content[2]).toMatchObject({ mimeType: "image/png", _meta: { "codex/imageDetail": "original" } });
    expect(Buffer.from(content[2]!.data!, "base64").equals(Buffer.from(PICTURE))).toBe(true);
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

describe("a slow or full app", () => {
  /** Holds back every request, or refuses it for lack of capacity, until told otherwise. */
  function obstructed(mode: "hang" | "full") {
    const control = { on: true };
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (!control.on) return fetch(url, init);
      if (mode === "full") return new Response("{}", { status: 503, headers: { "retry-after": "5" } });
      return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    }) as unknown as typeof fetch;
    return { control, fetchImpl };
  }

  for (const mode of ["hang", "full"] as const) {
    test(`${mode}: initialize does not wait for it, and its recovery is announced`, async () => {
      launch();
      const { control, fetchImpl } = obstructed(mode);
      const client = connect({ fetchImpl, initializeWaitMs: 20, requestTimeoutMs: 1_200 });
      const started = performance.now();
      expect((await client.open()).instructions).toStartWith(OFFLINE_NOTICE);
      expect(performance.now() - started).toBeLessThan(800);
      if (mode === "full") {
        expect((await client.request("tools/list")).error?.message).toContain("too many");
        await client.bridge.tick();
        expect(await client.changes()).toBe(0);
      }
      control.on = false;
      if (mode === "hang") await Bun.sleep(1_300);
      await client.bridge.tick();
      expect(await client.changes()).toBe(1);
      expect(await client.toolNames()).toContain("compile_circuit");
    }, 10_000);
  }

  test("an app at capacity keeps the session it already gave us", async () => {
    const app = launch();
    const { control, fetchImpl } = obstructed("full");
    control.on = false;
    const client = connect({ fetchImpl });
    await client.open();
    control.on = true;
    await client.bridge.tick();
    control.on = false;
    await client.toolNames();
    expect(await client.changes()).toBe(0);
    expect(app.sessions).toBe(1);
  });

  test("a request can be cancelled while the session is still being opened", async () => {
    launch();
    const { fetchImpl } = obstructed("hang");
    const client = connect({ fetchImpl });
    const started = performance.now();
    const pending = client.bridge.handleClientMessage({ jsonrpc: "2.0", id: 5, method: "tools/list" });
    await client.bridge.handleClientMessage({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 5 } });
    await pending;
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(client.sent).toEqual([]);
  });

  test("a status check that answers late does not undo a newer session", async () => {
    const app = launch();
    let release: ((response: Response) => void) | null = null;
    const client = connect({ fetchImpl: ((url: string, init?: RequestInit) => String(init?.body).includes('"ping"')
      ? new Promise<Response>((done) => { release = done; }) : fetch(url, init)) as unknown as typeof fetch });
    await client.open();
    const tick = client.bridge.tick();
    while (!release) await Bun.sleep(1);
    await app.change({});
    await client.toolNames();
    const announced = await client.changes();
    (release as (response: Response) => void)(new Response("{}", { status: 503 }));
    await tick;
    await client.toolNames();
    expect(await client.changes()).toBe(announced);
    expect(app.sessions).toBe(2);
  });

  test("closing while a session is being opened ends that session, and a hung app does not hold up the exit", async () => {
    const app = launch();
    const client = connect();
    const opening = client.bridge.handleClientMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    await client.bridge.close();
    await opening;
    expect(app.sessions).toBe(app.closedSessions);
    const { control, fetchImpl } = obstructed("hang");
    control.on = false;
    const hung = connect({ fetchImpl });
    await hung.open();
    control.on = true;
    const started = performance.now();
    await hung.bridge.close();
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("stdin framing", () => {
  const read = (...chunks: string[]) => {
    const messages: JsonRpcMessage[] = [];
    const answers: JsonRpcMessage[] = [];
    const reader = new LineReader((message) => messages.push(message), (answer) => answers.push(answer));
    for (const chunk of chunks) reader.push(chunk);
    return { ids: messages.map((message) => message.id), answers };
  };

  test("messages may be split, joined, batched and end in CRLF", () => {
    const one = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
    const two = '{"jsonrpc":"2.0","id":"b","method":"ping","params":{}}';
    expect(read(one.slice(0, 9), `${one.slice(9)}\r\n${two}`, "\n")).toEqual({ ids: [1, "b"], answers: [] });
    expect(read(`[${one},${two}]\n\n`)).toEqual({ ids: [1, "b"], answers: [] });
  });

  test("what is not a request is refused with the id it carried", () => {
    const { ids, answers } = read('{"jsonrpc":"2.0","id":7,"method":"tools/list","params":null}\n', "{broken\n", "null\n", "[]\n",
      '{"jsonrpc":"2.0","id":null,"method":"ping"}\n', '{"jsonrpc":"2.0","id":8,"result":{}}\n');
    expect(ids).toEqual([]);
    expect(answers.map((answer) => [answer.id, answer.error?.code])).toEqual([[7, -32600], [null, -32700], [null, -32600], [null, -32600], [null, -32600]]);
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
    expect(result.text).toContain("the same action_id does not prevent a second change");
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
    // Naming a design in one call is not a choice for the calls that follow.
    expect((await client.call("compile_circuit", { designId: "A" })).isError).toBe(false);
    expect((await client.call("compile_circuit")).text).toContain("Choose the design again");
    expect((await client.call("compile_circuit", { designId: "" })).text).toContain("Choose the design again");
    await client.call("designer_resolve_design", { query: "no match" });
    expect((await client.call("compile_circuit")).text).toContain("Choose the design again");
    await client.call("designer_use_design", { designId: "A" });
    expect((await client.call("compile_circuit")).isError).toBe(false);
  });

  test("a first call that was interrupted, timed out or failed still counts as work on a design", async () => {
    for (const fault of ["cut", "timeout", "failed"] as const) {
      const app = launch();
      let faulty = false;
      const client = connect({ callTimeoutMs: 60, fetchImpl: (async (url: string, init?: RequestInit) => {
        if (!faulty || !String(init?.body).includes("tools/call")) return fetch(url, init);
        if (fault === "cut") throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
        return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
      }) as unknown as typeof fetch });
      await client.open();
      await client.toolNames();
      faulty = fault !== "failed";
      expect((await client.call("designer_run_erc", { designId: fault === "failed" ? "deleted" : "A" })).isError).toBe(true);
      faulty = false;
      await app.change({});
      expect((await client.call("compile_circuit")).text).toContain("Choose the design again");
    }
  });

  test("a call answered by a session that is already gone does not count as a choice", async () => {
    const app = launch();
    const client = connect();
    await client.open();
    await client.toolNames();
    let release = () => {};
    app.gate = new Promise((done) => { release = done; });
    const pending = client.call("designer_use_design", { designId: "B" });
    while (app.calls.length === 0) await Bun.sleep(5);
    // The old app still answers while a new one has taken over the portfile.
    launch(TOKEN_B);
    await client.toolNames();
    release();
    expect((await pending).isError).toBe(false);
    expect((await client.call("compile_circuit")).text).toContain("Choose the design again");
  });

  test("clearing the pin is a choice, and the old pin does not come back", async () => {
    const app = launch();
    const client = connect();
    await client.open();
    await client.toolNames();
    await client.call("designer_use_design", { designId: "A" });
    await client.call("designer_use_design", { designId: null });
    expect((await client.call("compile_circuit")).isError).toBe(false);
    await app.change({});
    expect((await client.call("compile_circuit")).text).toContain("Choose the design again");
    await client.call("designer_use_design", { designId: null });
    expect((await client.call("compile_circuit")).isError).toBe(false);
  });

  test("a call that was provably not executed is sent once more", async () => {
    const app = launch();
    let fault: "refused" | "unauthorized" | null = null;
    const client = connect({ fetchImpl: (async (url: string, init?: RequestInit) => {
      const now = String(init?.body).includes("tools/call") ? fault : null;
      if (now) fault = null;
      if (now === "refused") throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      return now === "unauthorized" ? new Response(null, { status: 401 }) : fetch(url, init);
    }) as unknown as typeof fetch });
    await client.open();
    for (const next of ["refused", "unauthorized"] as const) {
      fault = next;
      expect((await client.call("designer_list_designs")).isError).toBe(false);
    }
    expect(app.calls).toHaveLength(2);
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

  test("a choice of design that timed out leaves no design chosen", async () => {
    const app = launch();
    const client = connect({ callTimeoutMs: 50 });
    await client.open();
    await client.toolNames();
    let release = () => {};
    app.gate = new Promise((done) => { release = done; });
    expect((await client.call("designer_use_design", { designId: "B" })).isError).toBe(true);
    // Bun 1.3.0 crashes when a server answers a request before it has noticed that the client left.
    while (!app.requests.some((entry) => entry.rpc === "tools/call" && entry.signal.aborted)) await Bun.sleep(5);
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
    writeFileSync(portfilePath(), "null");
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
    const named = BRIDGE_INSTRUCTIONS.match(/\b(?:designer|library|compile|assistant|knowledge|pcb|schematic)_\w+/g) ?? [];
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
