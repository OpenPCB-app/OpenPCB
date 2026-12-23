import type { JsonRpcMessage } from "./sse";

type Answer = (message: JsonRpcMessage) => void;

/**
 * Splits the client's newline-delimited JSON into messages. Input that is not a
 * JSON-RPC message is answered with an error, so that no request waits forever.
 */
export class LineReader {
  private buffered = "";

  constructor(
    private readonly onMessage: (message: JsonRpcMessage) => void,
    private readonly answer: Answer,
  ) {}

  push(text: string): void {
    const lines = (this.buffered + text).split("\n");
    this.buffered = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) this.readLine(line);
  }

  private readLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.refuse(null, -32700, "Parse error");
      return;
    }
    // Revision 2025-03-26 lets a client send batches.
    const batch = Array.isArray(parsed) && parsed.length > 0 ? (parsed as unknown[]) : [parsed];
    for (const item of batch) this.readMessage(item);
  }

  private readMessage(value: unknown): void {
    const message = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    const { id, method, params } = message;
    const validId = typeof id === "string" || typeof id === "number";
    const isResponse = method === undefined && ("result" in message || "error" in message);
    if (message.jsonrpc === "2.0" && isResponse) return;
    const validParams = params === undefined || (typeof params === "object" && params !== null && !Array.isArray(params));
    if (message.jsonrpc !== "2.0" || typeof method !== "string" || !validParams || (id !== undefined && !validId)) {
      this.refuse(validId ? id : null, -32600, "Invalid Request");
      return;
    }
    this.onMessage(message as unknown as JsonRpcMessage);
  }

  private refuse(id: string | number | null, code: number, message: string): void {
    this.answer({ jsonrpc: "2.0", id, error: { code, message } });
  }
}
