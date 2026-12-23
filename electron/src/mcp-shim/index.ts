/**
 * `openpcb-mcp`: stdio ⇄ Streamable HTTP bridge into the running OpenPCB app.
 *
 * It starts and stays up without the app (see `bridge.ts`), but every design
 * tool needs the app. There is no headless fallback on purpose: two writers on
 * one SQLite file is a worse failure mode than a clear "start OpenPCB" message.
 */

import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { McpBridge } from "./bridge";
import { defaultDiscoveryEnv } from "./portfile";
import type { JsonRpcMessage } from "./sse";

// stdout is the JSON-RPC channel: diagnostics there would corrupt it.
function log(message: string): void {
  process.stderr.write(`openpcb-mcp: ${message}\n`);
}

async function main(): Promise<void> {
  const stdio = new StdioServerTransport();
  let closing = false;
  const shutdown = (code: number) => {
    if (closing) return;
    closing = true;
    void bridge
      .close()
      .then(() => stdio.close())
      .catch((error: unknown) => log(`shutdown failed: ${String(error)}`))
      .finally(() => process.exit(code));
  };
  const bridge = new McpBridge({
    discovery: defaultDiscoveryEnv(),
    clientName: process.env.OPENPCB_MCP_CLIENT?.trim() || undefined,
    log,
    send: (message) => {
      void stdio.send(message as Parameters<typeof stdio.send>[0]).catch((error: unknown) => {
        log(`stdout write failed: ${String(error)}`);
        shutdown(1);
      });
    },
  });

  stdio.onmessage = (message) => {
    void bridge
      .handleClientMessage(message as JsonRpcMessage)
      .catch((error: unknown) => log(`message handling failed: ${String(error)}`));
  };
  stdio.onclose = () => shutdown(0);
  stdio.onerror = (error) => log(`stdio error: ${error.message}`);
  // A client stops a stdio server by closing its stdin.
  process.stdin.on("end", () => shutdown(0));
  process.stdout.on("error", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));

  await stdio.start();
  bridge.start();
}

main().catch((error: unknown) => {
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
