import { createParser, type EventSourceMessage } from "eventsource-parser";

export type JsonRpcId = string | number;

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: JsonRpcId | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Read a Streamable HTTP SSE body until the JSON-RPC response for `requestId`
 * arrives; notifications on the way (progress) go to `onNotification`. Returns
 * null when the stream ends without that response. A malformed event is
 * skipped: the response may still follow it.
 */
export async function readJsonRpcSse(
  body: ReadableStream<Uint8Array>,
  requestId: JsonRpcId,
  onNotification?: (notification: JsonRpcMessage) => void,
): Promise<JsonRpcMessage | null> {
  const decoder = new TextDecoder();
  let response: JsonRpcMessage | null = null;
  const parser = createParser({
    onEvent(event: EventSourceMessage) {
      if (response || !event.data) return;
      let parsed: JsonRpcMessage;
      try {
        parsed = JSON.parse(event.data) as JsonRpcMessage;
      } catch {
        return;
      }
      if ("result" in parsed || "error" in parsed) {
        if (parsed.id === requestId) response = parsed;
      } else if (parsed.method && parsed.id === undefined) {
        onNotification?.(parsed);
      }
    },
  });
  const reader = body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (value) parser.feed(decoder.decode(value, { stream: true }));
    if (response) {
      void reader.cancel().catch(() => undefined);
      return response;
    }
    if (done) break;
  }
  // A last event without its blank line, or a character cut by the last chunk.
  parser.feed(`${decoder.decode()}\n\n`);
  return response;
}
