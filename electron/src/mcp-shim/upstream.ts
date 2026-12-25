/**
 * The bridge's MCP session with the running OpenPCB app.
 *
 * The app ends a session whenever it restarts, whenever the user changes an
 * MCP setting, and after 30 idle minutes. This class owns that session on the
 * client's behalf: it opens one on demand, notices when it is gone, opens the
 * next one and restores the pinned design.
 *
 * Two rules protect the user's designs:
 *
 * - A tool call that may have reached the app is never sent again. Only a
 *   refused connection or a refused session (401/404) proves that it did not.
 * - After a session is lost, a call that names no design is refused until the
 *   pin is restored or the agent chooses again. A new session would otherwise
 *   follow whatever design the UI shows, which need not be the agent's.
 */

import { discoverPortfile, type DiscoveryEnv, type DiscoveryResult, type Portfile } from "./portfile";
import { readJsonRpcSse, type JsonRpcMessage } from "./sse";

/** The revision offered to the app. The client's own is negotiated by the bridge. */
const UPSTREAM_PROTOCOL_VERSION = "2025-06-18";
/** Above AgentKit's 120 s limit per call, because calls of one session run one at a time. */
const CALL_TIMEOUT_MS = 240_000;
const REQUEST_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 1_000;

const PIN_TOOL = "designer_use_design";
const CREATE_TOOL = "designer_create_design";
/** They can change the session's design, so an older pin must not be restored over them. */
const CHOOSING_TOOLS = new Set([PIN_TOOL, CREATE_TOOL, "designer_resolve_design"]);

export type UpstreamErrorKind =
  | "not-running"
  | "incompatible"
  | "disabled"
  | "busy"
  | "unauthorized"
  | "not-available"
  | "interrupted"
  | "timeout"
  | "cancelled"
  | "session-reset"
  | "protocol";

export class UpstreamError extends Error {
  constructor(
    readonly kind: UpstreamErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "UpstreamError";
  }
}

export type Availability = "unknown" | "up" | "disabled" | "down";

export interface UpstreamOptions {
  discovery: DiscoveryEnv;
  /** Display name for the app's activity list. It confers no rights. */
  clientName: () => string;
  /** Whether a tool resolves a design when the call names none. */
  targetsDesign: (tool: string) => boolean;
  /** The tool list the client holds may be out of date. */
  onChange?: () => void;
  fetchImpl?: typeof fetch;
  callTimeoutMs?: number;
  requestTimeoutMs?: number;
}

interface Session {
  id: string;
  protocolVersion: string;
  portfile: Portfile;
  serverInfo: { name?: string; version?: string } | null;
}

interface RequestOptions {
  signal?: AbortSignal;
  onNotification?: (notification: JsonRpcMessage) => void;
}

const INTERRUPTED_CALL =
  "The connection to OpenPCB broke during this call. It may or may not have been applied, and it was not sent again. Read the design before you repeat it: if OpenPCB restarted, the same action_id does not prevent a second change.";
const SESSION_RESET =
  "The OpenPCB session was reset, and with it the choice of design. Choose the design again with designer_use_design, or pass designId.";

function sameEndpoint(a: Portfile | null, b: Portfile | null): boolean {
  return a === b || Boolean(a && b && a.url === b.url && a.token === b.token && a.pid === b.pid);
}

/** The connection was never made, so nothing can have been executed. */
function neverSent(error: unknown): boolean {
  for (let current: unknown = error; current && typeof current === "object"; current = (current as { cause?: unknown }).cause) {
    const { code, errors } = current as { code?: unknown; errors?: unknown };
    // Bun 1.3 reports ConnectionRefused even if the server already began
    // executing a POST and closed its socket. Only trust Node's connect error.
    if (code === "ECONNREFUSED") return true;
    if (Array.isArray(errors) && errors.length > 0) return errors.every(neverSent);
  }
  return false;
}

function headerText(value: string): string {
  return value.replace(/[^\x20-\x7e]/g, "?").trim().slice(0, 120);
}

async function errorMessageOf(response: Response): Promise<string | null> {
  const text = await response.text().catch(() => "");
  try {
    const { error, detail } = JSON.parse(text) as { error?: { message?: string }; detail?: string };
    return error?.message ?? detail ?? null;
  } catch {
    return null;
  }
}

export class Upstream {
  private portfile: Portfile | null = null;
  private portfileLocation: string | null = null;
  private discovery: DiscoveryResult | null = null;
  private session: Session | null = null;
  private opening: Promise<Session> | null = null;
  /** The design to pin again in the next session. */
  private pin: string | null = null;
  /** The live session may be bound to a design, so losing it loses a choice. */
  private designUsed = false;
  /** Calls that name no design are refused. */
  private mustChoose = false;
  private closed = false;
  /** The client holds a fallback list and has to hear when the app answers. */
  private listOutdated = false;
  private state: Availability = "unknown";
  private lastContact = 0;
  private nextId = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;

  constructor(private readonly options: UpstreamOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  get portfilePath(): string | null {
    return this.portfileLocation;
  }

  /** Open a session if there is none, and describe the server behind it. */
  async connect(signal?: AbortSignal): Promise<Session["serverInfo"]> {
    return (await this.ensureSession(signal)).serverInfo;
  }

  /** The client got a fallback instead of the app's lists: announce the app once it answers. */
  announceRecovery(): void {
    this.listOutdated = true;
  }

  /** Send one client request and return the app's response to it. */
  async request(message: JsonRpcMessage, options: RequestOptions = {}): Promise<JsonRpcMessage> {
    try {
      return await this.exchange(message, options);
    } catch (error) {
      const unknownOutcome = error instanceof UpstreamError && ["interrupted", "timeout", "cancelled"].includes(error.kind);
      if (unknownOutcome && message.method === "tools/call" && CHOOSING_TOOLS.has(callOf(message).name)) this.forgetDesign();
      throw error;
    }
  }

  private async exchange(message: JsonRpcMessage, options: RequestOptions): Promise<JsonRpcMessage> {
    const isCall = message.method === "tools/call";
    for (let attempt = 0; ; attempt += 1) {
      const last = attempt > 0;
      const session = await this.ensureSession(options.signal);
      if (isCall) this.admitCall(message);
      let response: Response;
      try {
        response = await this.post(session, message, options.signal,
          isCall ? this.options.callTimeoutMs ?? CALL_TIMEOUT_MS : this.requestTimeoutMs);
      } catch (error) {
        const failure = this.classify(error, options.signal, isCall);
        if (failure.kind === "cancelled" || failure.kind === "timeout") throw failure;
        this.dropSession(session);
        const mayRepeat = !isCall || failure.kind === "not-running";
        if (mayRepeat && !last) continue;
        if (failure.kind === "not-running") this.setAvailability("down");
        throw failure;
      }
      if ((response.status === 401 || response.status === 404) && !last) {
        await response.body?.cancel().catch(() => undefined);
        this.dropSession(session);
        continue;
      }
      if (!response.ok) throw await this.refusal(response, session);
      let answer: JsonRpcMessage | null;
      try {
        answer = await this.readAnswer(response, message, options.onNotification);
      } catch (error) {
        const failure = this.classify(error, options.signal, isCall);
        if (failure.kind === "cancelled" || failure.kind === "timeout") throw failure;
        answer = null;
      }
      if (!answer) {
        // The app closed the stream: it quit, or a settings change ended the session.
        this.dropSession(session);
        if (!isCall && !last) continue;
        throw new UpstreamError("interrupted", isCall ? INTERRUPTED_CALL : "The connection to OpenPCB broke. Try again.");
      }
      this.lastContact = Date.now();
      if (isCall) this.noteCall(session, message, answer);
      return answer;
    }
  }

  /** Forward a cancellation. Best effort: the call may already have finished. */
  async cancel(message: JsonRpcMessage): Promise<void> {
    if (this.session) await this.notify(this.session, message).catch(() => undefined);
  }

  /** Follow the app's starts, stops and settings changes without a client request. */
  async tick(pingMs: number): Promise<void> {
    const moved = this.refresh();
    if (!this.portfile) {
      this.setAvailability("down");
      return;
    }
    if (this.opening || (!moved && this.state !== "unknown" && Date.now() - this.lastContact < pingMs)) return;
    await this.probe();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.opening) await Promise.race([this.opening.catch(() => undefined), delay(CLOSE_TIMEOUT_MS)]);
    const session = this.session;
    this.session = null;
    if (session) await this.endSession(session);
  }

  // ─── session ────────────────────────────────────────────────────────

  private async endSession(session: Session): Promise<void> {
    await this.fetchImpl(session.portfile.url, {
      method: "DELETE",
      headers: this.headers(session.portfile, session),
      signal: AbortSignal.timeout(CLOSE_TIMEOUT_MS),
    }).catch(() => undefined);
  }

  private async ensureSession(signal?: AbortSignal): Promise<Session> {
    if (this.refresh() || !this.session) {
      this.opening ??= this.openSession().finally(() => {
        this.opening = null;
      });
      // The opening is shared by all waiting requests, so one cancellation
      // stops only its own wait.
      return signal ? Promise.race([this.opening, aborted(signal)]) : this.opening;
    }
    return this.session;
  }

  private async openSession(): Promise<Session> {
    for (let attempt = 0; ; attempt += 1) {
      const portfile = this.portfile;
      if (!portfile) {
        this.setAvailability("down");
        throw this.unavailable();
      }
      const message: JsonRpcMessage = {
        jsonrpc: "2.0",
        id: this.internalId(),
        method: "initialize",
        params: {
          protocolVersion: UPSTREAM_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: this.options.clientName(), version: "1" },
        },
      };
      let response: Response;
      try {
        response = await this.send(portfile, null, message, this.requestTimeoutMs);
      } catch (error) {
        const failure = this.classify(error, undefined, false);
        if (attempt === 0 && this.movedFrom(portfile)) continue;
        if (failure.kind === "not-running") this.setAvailability("down");
        throw failure;
      }
      if (response.status === 401 && attempt === 0 && this.movedFrom(portfile)) continue;
      if (!response.ok) throw await this.refusal(response, null);
      const id = response.headers.get("mcp-session-id");
      const answer = await this.readAnswer(response, message).catch(() => null);
      const result = answer?.result as { protocolVersion?: string; serverInfo?: Session["serverInfo"] } | undefined;
      if (!id || !result) {
        throw new UpstreamError("protocol", answer?.error?.message ?? "OpenPCB did not open an MCP session.");
      }
      const session: Session = {
        id,
        portfile,
        protocolVersion: result.protocolVersion ?? UPSTREAM_PROTOCOL_VERSION,
        serverInfo: result.serverInfo ?? null,
      };
      try {
        await this.notify(session, { jsonrpc: "2.0", method: "notifications/initialized" });
        await this.restorePin(session);
      } catch (error) {
        void this.endSession(session);
        throw this.classify(error, undefined, false);
      }
      if (this.closed) {
        await this.endSession(session);
        throw new UpstreamError("cancelled", "The bridge is shutting down.");
      }
      this.session = session;
      this.lastContact = Date.now();
      this.setAvailability("up");
      return session;
    }
  }

  private async restorePin(session: Session): Promise<void> {
    const pin = this.pin;
    if (!pin) return;
    const message: JsonRpcMessage = {
      jsonrpc: "2.0",
      id: this.internalId(),
      method: "tools/call",
      params: { name: PIN_TOOL, arguments: { designId: pin } },
    };
    const response = await this.post(session, message, undefined, this.requestTimeoutMs);
    const restored = succeeded(response.ok ? await this.readAnswer(response, message) : null);
    this.designUsed = true;
    // A call on the old session may have changed the choice meanwhile.
    if (this.pin !== pin) return;
    if (restored) this.mustChoose = false;
    else this.pin = null;
  }

  private dropSession(session: Session): void {
    if (this.session !== session) return;
    this.session = null;
    if (this.designUsed) this.mustChoose = true;
    this.designUsed = false;
    this.options.onChange?.();
  }

  private forgetDesign(): void {
    this.pin = null;
    this.mustChoose = true;
  }

  private admitCall(message: JsonRpcMessage): void {
    const { name, designId } = callOf(message);
    const chooses = CHOOSING_TOOLS.has(name);
    if (!chooses && !this.options.targetsDesign(name)) return;
    if (this.mustChoose && !chooses && !designId) throw new UpstreamError("session-reset", SESSION_RESET);
    // Before the call is sent: it can bind the session even if no answer arrives.
    this.designUsed = true;
  }

  /**
   * Only an explicit choice lifts `mustChoose`. A call that names its design does
   * not, and neither does designer_resolve_design, which succeeds without a match.
   */
  private noteCall(session: Session, message: JsonRpcMessage, answer: JsonRpcMessage): void {
    const { name, designId } = callOf(message);
    if (!CHOOSING_TOOLS.has(name) || !succeeded(answer)) return;
    if (this.session !== session) {
      this.forgetDesign();
      return;
    }
    this.pin = name === PIN_TOOL ? designId : null;
    if (name === PIN_TOOL || name === CREATE_TOOL) this.mustChoose = false;
  }

  // ─── discovery ──────────────────────────────────────────────────────

  /** Re-read the portfile. A different endpoint ends the session. */
  private refresh(): boolean {
    this.discovery = discoverPortfile(this.options.discovery);
    const next = this.discovery.ok ? this.discovery.portfile : null;
    const moved = !sameEndpoint(this.portfile, next);
    this.portfile = next;
    if (this.discovery.ok) this.portfileLocation = this.discovery.path;
    if (moved && this.session) this.dropSession(this.session);
    return moved;
  }

  private movedFrom(portfile: Portfile): boolean {
    this.refresh();
    return !sameEndpoint(this.portfile, portfile);
  }

  private async probe(): Promise<void> {
    const portfile = this.portfile;
    if (!portfile) return;
    const session = this.session;
    let response: Response;
    try {
      // Without a session the app refuses a ping, but only after it has checked
      // that MCP is on, and it creates nothing. An initialize would add a chat.
      response = await this.send(portfile, session,
        { jsonrpc: "2.0", id: this.internalId(), method: "ping" }, PROBE_TIMEOUT_MS);
    } catch (error) {
      if (neverSent(error) && this.session === session && !this.opening && sameEndpoint(this.portfile, portfile)) {
        if (session) this.dropSession(session);
        this.setAvailability("down");
      }
      return;
    }
    await response.body?.cancel().catch(() => undefined);
    // A request may have opened another session meanwhile: this answer is old news.
    if (this.session !== session || this.opening || !sameEndpoint(this.portfile, portfile)) return;
    this.lastContact = Date.now();
    if (response.status === 503) {
      if (response.headers.has("retry-after")) return;
      if (session) this.dropSession(session);
      this.setAvailability("disabled");
    } else if (session && (response.status === 404 || response.status === 401)) {
      this.dropSession(session);
      this.lastContact = 0;
    } else {
      this.setAvailability(response.status === 401 || response.status === 404 ? "down" : "up");
    }
  }

  private setAvailability(next: Availability): void {
    const previous = this.state;
    this.state = next;
    const recovered = next === "up" && this.listOutdated;
    if (recovered) this.listOutdated = false;
    if (recovered || (previous !== next && previous !== "unknown")) this.options.onChange?.();
  }

  // ─── HTTP ───────────────────────────────────────────────────────────

  private headers(portfile: Portfile, session: Session | null): Record<string, string> {
    return {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${portfile.token}`,
      "x-openpcb-mcp-client": headerText(this.options.clientName()) || "MCP client",
      ...(session ? { "mcp-session-id": session.id, "mcp-protocol-version": session.protocolVersion } : {}),
    };
  }

  private send(
    portfile: Portfile,
    session: Session | null,
    message: JsonRpcMessage,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    return this.fetchImpl(portfile.url, {
      method: "POST",
      redirect: "error",
      headers: this.headers(portfile, session),
      body: JSON.stringify(message),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }

  private post(session: Session, message: JsonRpcMessage, signal: AbortSignal | undefined, timeoutMs: number): Promise<Response> {
    return this.send(session.portfile, session, message, timeoutMs, signal);
  }

  private async notify(session: Session, message: JsonRpcMessage): Promise<void> {
    const response = await this.post(session, message, undefined, this.requestTimeoutMs);
    await response.body?.cancel().catch(() => undefined);
  }

  private async readAnswer(
    response: Response,
    message: JsonRpcMessage,
    onNotification?: (notification: JsonRpcMessage) => void,
  ): Promise<JsonRpcMessage | null> {
    if (message.id === undefined || message.id === null) return null;
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      return response.body ? readJsonRpcSse(response.body, message.id, onNotification) : null;
    }
    const text = await response.text();
    return text.trim() ? (JSON.parse(text) as JsonRpcMessage) : null;
  }

  private internalId(): string {
    this.nextId += 1;
    return `openpcb-bridge-${this.nextId}`;
  }

  // ─── errors ─────────────────────────────────────────────────────────

  private classify(error: unknown, signal: AbortSignal | undefined, isCall: boolean): UpstreamError {
    if (error instanceof UpstreamError) return error;
    if (signal?.aborted) return new UpstreamError("cancelled", "Request cancelled.");
    if ((error as { name?: string } | null)?.name === "TimeoutError") {
      return new UpstreamError("timeout", isCall
        ? "OpenPCB did not answer in time. The call may still be running or may have been applied. Read the design before you repeat it."
        : "OpenPCB did not answer in time.");
    }
    if (neverSent(error)) return this.unavailable();
    return new UpstreamError("interrupted", isCall ? INTERRUPTED_CALL : "The connection to OpenPCB broke. Try again.");
  }

  private unavailable(): UpstreamError {
    if (this.discovery && !this.discovery.ok) return new UpstreamError(this.discovery.reason, this.discovery.message);
    return new UpstreamError("not-running", "OpenPCB is not running. Ask the user to start the OpenPCB app, then try again.");
  }

  private async refusal(response: Response, session: Session | null): Promise<UpstreamError> {
    const detail = await errorMessageOf(response);
    if (response.status === 503 && response.headers.has("retry-after")) {
      return new UpstreamError("busy", "OpenPCB has too many MCP sessions open. Close some, or try again in a moment.");
    }
    if (session && (response.status === 404 || response.status === 401)) {
      this.dropSession(session);
      return new UpstreamError("interrupted", "OpenPCB ended the session before it handled this request. Try again.");
    }
    switch (response.status) {
      case 503:
        if (session) this.dropSession(session);
        this.setAvailability("disabled");
        return new UpstreamError("disabled", detail ??
          "OpenPCB's MCP server is disabled. Ask the user to enable it in Settings → Assistant → MCP.");
      case 401:
        this.setAvailability("down");
        return new UpstreamError("unauthorized", "OpenPCB refused the access token. Ask the user to restart OpenPCB.");
      case 404:
        this.setAvailability("down");
        return new UpstreamError("not-available", "This OpenPCB version does not offer MCP. Ask the user to update OpenPCB.");
      default:
        return new UpstreamError("protocol", `OpenPCB refused the request (HTTP ${response.status})${detail ? `: ${detail}` : "."}`);
    }
  }
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(new UpstreamError("cancelled", "Request cancelled."));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

/** `designId` as the app reads it: an empty string or another type names no design. */
function callOf(message: JsonRpcMessage): { name: string; designId: string | null } {
  const args = message.params?.arguments;
  const designId = args && typeof args === "object" ? (args as Record<string, unknown>).designId : null;
  return { name: String(message.params?.name ?? ""), designId: typeof designId === "string" && designId ? designId : null };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function succeeded(answer: JsonRpcMessage | null): boolean {
  return Boolean(answer?.result && !answer.error && (answer.result as { isError?: boolean }).isError !== true);
}
