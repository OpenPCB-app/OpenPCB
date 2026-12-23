/**
 * The MCP server a stdio client (Claude Code, Claude Desktop) talks to.
 *
 * It answers `initialize`, `ping` and, while OpenPCB cannot be reached, the
 * list methods itself, so the client registers the server whether or not the
 * app is running. Everything else goes to the app (`upstream.ts`). Every client
 * request gets exactly one answer, except one that the client cancelled.
 */

import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BRIDGE_INSTRUCTIONS, OFFLINE_NOTICE } from "./instructions";
import { candidatePaths, type DiscoveryEnv } from "./portfile";
import type { JsonRpcMessage } from "./sse";
import { Upstream, UpstreamError } from "./upstream";

/** Protocol revisions offered to the client, newest first. */
const CLIENT_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const TOOLS_CACHE_FILE = "mcp-tools-cache.json";
/** The client is starting up and waits for this answer: do not hold it for a busy app. */
const INITIALIZE_WAIT_MS = 5_000;
const POLL_MS = 3_000;
const PING_MS = 15_000;

const LIST_FALLBACKS: Record<string, unknown> = {
  "prompts/list": { prompts: [] },
  "resources/list": { resources: [] },
  "resources/templates/list": { resourceTemplates: [] },
};

interface ToolList {
  tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
}

export interface BridgeOptions {
  discovery: DiscoveryEnv;
  /** Sends a message to the client (stdout). */
  send: (message: JsonRpcMessage) => void;
  clientName?: string;
  pollMs?: number;
  pingMs?: number;
  fetchImpl?: typeof fetch;
  callTimeoutMs?: number;
  requestTimeoutMs?: number;
  initializeWaitMs?: number;
  log?: (message: string) => void;
}

export class McpBridge {
  private readonly upstream: Upstream;
  private clientName: string;
  private initialized = false;
  private announcing = false;
  private ticking = false;
  private closed = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private tools: ToolList | null;
  private readonly inFlight = new Map<string | number, AbortController>();

  constructor(private readonly options: BridgeOptions) {
    this.clientName = options.clientName ?? "MCP client";
    this.upstream = new Upstream({
      discovery: options.discovery,
      clientName: () => this.clientName,
      targetsDesign: (tool) => this.targetsDesign(tool),
      onChange: () => this.announceChange(),
      fetchImpl: options.fetchImpl,
      callTimeoutMs: options.callTimeoutMs,
      requestTimeoutMs: options.requestTimeoutMs,
    });
    this.tools = this.readToolsCache();
  }

  start(): void {
    this.timer ??= setInterval(() => void this.tick(), this.options.pollMs ?? POLL_MS);
  }

  async tick(): Promise<void> {
    if (this.closed || this.ticking) return;
    this.ticking = true;
    try {
      await this.upstream.tick(this.options.pingMs ?? PING_MS);
    } catch (error) {
      this.options.log?.(`status check failed: ${messageOf(error)}`);
    } finally {
      this.ticking = false;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const controller of this.inFlight.values()) controller.abort();
    await this.upstream.close();
  }

  async handleClientMessage(message: JsonRpcMessage): Promise<void> {
    if (message.method === undefined) return;
    if (message.id === undefined || message.id === null) {
      await this.handleNotification(message);
      return;
    }
    const answer = await this.answer({ ...message, id: message.id });
    if (answer) this.options.send(answer);
  }

  // ─── requests ───────────────────────────────────────────────────────

  private async handleNotification(message: JsonRpcMessage): Promise<void> {
    if (message.method === "notifications/initialized") {
      this.initialized = true;
      return;
    }
    if (message.method !== "notifications/cancelled") return;
    const controller = this.inFlight.get(message.params?.requestId as string | number);
    if (!controller) return;
    controller.abort();
    await this.upstream.cancel(message);
  }

  private async answer(message: JsonRpcMessage & { id: string | number }): Promise<JsonRpcMessage | null> {
    switch (message.method) {
      case "initialize":
        return this.initialize(message);
      case "ping":
        return { jsonrpc: "2.0", id: message.id, result: {} };
      case "server/discover":
        // Tells a newer client to fall back to the `initialize` handshake.
        return failure(message.id, -32601, "Method not found: server/discover");
      default:
        return this.forward(message);
    }
  }

  private async initialize(message: JsonRpcMessage & { id: string | number }): Promise<JsonRpcMessage> {
    const { protocolVersion, clientInfo } = (message.params ?? {}) as {
      protocolVersion?: string;
      clientInfo?: { name?: string };
    };
    if (clientInfo?.name && !this.options.clientName) this.clientName = clientInfo.name;
    let server: { name?: string; version?: string } | null = null;
    let offline = false;
    try {
      server = await this.upstream.connect(AbortSignal.timeout(this.options.initializeWaitMs ?? INITIALIZE_WAIT_MS));
    } catch (error) {
      offline = true;
      this.upstream.announceRecovery();
      this.options.log?.(`OpenPCB is not reachable yet: ${messageOf(error)}`);
    }
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: CLIENT_PROTOCOL_VERSIONS.includes(protocolVersion ?? "")
          ? protocolVersion
          : CLIENT_PROTOCOL_VERSIONS[0],
        capabilities: {
          tools: { listChanged: true },
          prompts: { listChanged: true },
          resources: { listChanged: true },
        },
        serverInfo: { name: server?.name ?? "openpcb", version: server?.version ?? "0.0.0" },
        instructions: offline ? OFFLINE_NOTICE + BRIDGE_INSTRUCTIONS : BRIDGE_INSTRUCTIONS,
      },
    };
  }

  private async forward(message: JsonRpcMessage & { id: string | number }): Promise<JsonRpcMessage | null> {
    const controller = new AbortController();
    this.inFlight.set(message.id, controller);
    try {
      const answer = await this.upstream.request(message, {
        signal: controller.signal,
        onNotification: (notification) => this.options.send(notification),
      });
      if (message.method === "tools/list" && answer.result) this.rememberTools(answer.result as ToolList);
      return controller.signal.aborted ? null : this.explain(message, answer);
    } catch (error) {
      return controller.signal.aborted ? null : this.fallback(message, error);
    } finally {
      this.inFlight.delete(message.id);
    }
  }

  /** A write tool vanishes when the user switches writes off; "Unknown tool" does not say so. */
  private explain(message: JsonRpcMessage & { id: string | number }, answer: JsonRpcMessage): JsonRpcMessage {
    const name = message.params?.name;
    const known = this.tools?.tools.some((tool) => tool.name === name);
    if (message.method !== "tools/call" || answer.error?.code !== -32602 || !known) return answer;
    if (!answer.error.message.includes("Unknown tool")) return answer;
    return toolFailure(message.id,
      `OpenPCB does not offer ${String(name)} at the moment. If it changes a design, the user has to enable "Allow writes" in OpenPCB Settings → Assistant → MCP.`);
  }

  private fallback(message: JsonRpcMessage & { id: string | number }, error: unknown): JsonRpcMessage {
    const text = error instanceof UpstreamError ? error.message : `OpenPCB bridge error: ${messageOf(error)}`;
    if (message.method === "tools/call") return toolFailure(message.id, text);
    if (message.method === "tools/list") this.upstream.announceRecovery();
    const offline = error instanceof UpstreamError && ["not-running", "incompatible", "disabled"].includes(error.kind);
    if (offline && message.method === "tools/list") {
      return { jsonrpc: "2.0", id: message.id, result: this.tools ?? { tools: [] } };
    }
    const empty = LIST_FALLBACKS[message.method ?? ""];
    if (offline && empty) return { jsonrpc: "2.0", id: message.id, result: empty };
    return failure(message.id, -32000, text);
  }

  // ─── tool list ──────────────────────────────────────────────────────

  private announceChange(): void {
    if (this.announcing || !this.initialized || this.closed) return;
    this.announcing = true;
    queueMicrotask(() => {
      this.announcing = false;
      for (const list of ["tools", "prompts", "resources"]) {
        this.options.send({ jsonrpc: "2.0", method: `notifications/${list}/list_changed` });
      }
    });
  }

  /**
   * Before the first tools/list the schema is unknown. Then every tool counts as
   * targeting a design, except the ones an agent needs in order to choose one.
   */
  private targetsDesign(name: string): boolean {
    const tool = this.tools?.tools.find((entry) => entry.name === name);
    return tool ? Boolean(tool.inputSchema?.properties?.designId) : !/^(designer_list_designs$|library_)/.test(name);
  }

  private readToolsCache(): ToolList | null {
    for (const portfile of candidatePaths(this.options.discovery)) {
      try {
        const parsed = JSON.parse(readFileSync(join(dirname(portfile), TOOLS_CACHE_FILE), "utf8")) as ToolList;
        if (Array.isArray(parsed.tools)) return parsed;
      } catch {
        // No usable list there.
      }
    }
    return null;
  }

  private rememberTools(list: ToolList): void {
    if (!Array.isArray(list.tools)) return;
    this.tools = list;
    const portfile = this.upstream.portfilePath;
    if (!portfile) return;
    const path = join(dirname(portfile), TOOLS_CACHE_FILE);
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(list), { encoding: "utf8", mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, path);
    } catch (error) {
      this.options.log?.(`could not store the tool list: ${messageOf(error)}`);
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Locked by another program: a stale temporary file does no harm.
      }
    }
  }
}

function failure(id: string | number, code: number, message: string): JsonRpcMessage {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** A failed result rather than a protocol error, so the model reads the text. */
function toolFailure(id: string | number, text: string): JsonRpcMessage {
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
