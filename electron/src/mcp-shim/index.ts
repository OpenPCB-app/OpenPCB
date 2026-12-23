/**
 * `openpcb-mcp`: stdio ⇄ Streamable HTTP bridge into the running OpenPCB app.
 *
 * It starts and stays up without the app (see `bridge.ts`), but every design
 * tool needs the app. There is no headless fallback on purpose: two writers on
 * one SQLite file is a worse failure mode than a clear "start OpenPCB" message.
 */

import { McpBridge } from "./bridge";
import { defaultDiscoveryEnv } from "./portfile";
import type { JsonRpcMessage } from "./sse";
import { LineReader } from "./stdio";

// stdout is the JSON-RPC channel: diagnostics there would corrupt it.
function log(message: string): void {
  process.stderr.write(`openpcb-mcp: ${message}\n`);
}

function send(message: JsonRpcMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const bridge = new McpBridge({
  discovery: defaultDiscoveryEnv(),
  clientName: process.env.OPENPCB_MCP_CLIENT?.trim() || undefined,
  log,
  send,
});

let closing = false;
function shutdown(): void {
  if (closing) return;
  closing = true;
  void bridge
    .close()
    .catch((error: unknown) => log(`shutdown failed: ${String(error)}`))
    .finally(() => process.exit(0));
}

const reader = new LineReader((message) => {
  void bridge
    .handleClientMessage(message)
    .catch((error: unknown) => log(`message handling failed: ${String(error)}`));
}, send);

process.stdin.setEncoding("utf8");
process.stdin.on("data", (text: string) => reader.push(text));
// A client stops a stdio server by closing its stdin.
process.stdin.on("end", shutdown);
process.stdin.on("error", shutdown);
process.stdout.on("error", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
bridge.start();
