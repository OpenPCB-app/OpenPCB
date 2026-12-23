/**
 * Checks the stdio bridge and the running app the way Claude Code uses them,
 * without an AI model. Run it before `docs/assistant/mcp-smoke-test.md`.
 *
 *   bun scripts/mcp-smoke-preflight.ts            reads only
 *   bun scripts/mcp-smoke-preflight.ts --write    also edits a new design
 *   ... --bridge <command> [args]                 test another bridge; must come last
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  defaultDiscoveryEnv,
  discoverPortfile,
} from "../electron/src/mcp-shim/portfile";

type Fields = Record<string, unknown>;
interface Reply {
  id?: number;
  result?: Fields;
  error?: { message: string };
}

const TIMEOUT_MS = 20_000;
const args = process.argv.slice(2);
const split = args.indexOf("--bridge");
const options = split < 0 ? args : args.slice(0, split);
const custom = split < 0 ? [] : args.slice(split + 1);
const write = options.includes("--write");
const unknown = options.filter((option) => option !== "--write");
if (unknown.length > 0 || (split >= 0 && custom.length === 0)) {
  console.error("Usage: bun scripts/mcp-smoke-preflight.ts [--write] [--bridge <command> [args]]");
  process.exit(2);
}

class Stop extends Error {}
const pass = (text: string): void => console.log(`PASS  ${text}`);
function check(ok: boolean, text: string, fix: string): asserts ok {
  if (!ok) throw new Stop(`FAIL  ${text}\n      ${fix}`);
  pass(text);
}

const shim = resolve(import.meta.dirname, "../electron/dist/mcp/shim.js");
const command = custom.length > 0 ? custom : ["node", shim];

async function main(): Promise<void> {
  if (custom.length === 0)
    check(
      existsSync(shim),
      "The bridge is built",
      "Start the app with `npm run dev:electron`: it builds the bridge.",
    );
  const app = discoverPortfile(defaultDiscoveryEnv());
  check(
    app.ok,
    "The app is running",
    app.ok ? "" : `${app.message}\n      Looked in: ${app.checked.join(", ")}`,
  );

  const child = spawn(command[0]!, command.slice(1), {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const waiting = new Map<number, (reply: Reply) => void>();
  let log = "";
  let ended = "";
  const end = (reason: string): void => {
    ended ||= reason;
    for (const answer of waiting.values()) answer({ error: { message: ended } });
    waiting.clear();
  };
  child.stderr.on("data", (text: Buffer) => (log = `${log}${text}`.slice(-2000)));
  child.stdin.on("error", () => undefined);
  child.on("error", (error) => end(`the bridge did not start: ${error.message}`));
  child.on("exit", (code) => end(`the bridge ended with code ${code}. ${log}`));
  createInterface({ input: child.stdout }).on("line", (line) => {
    let reply: Reply;
    try {
      reply = JSON.parse(line) as Reply;
    } catch {
      end(`the bridge printed something that is not JSON: ${line.slice(0, 200)}`);
      return;
    }
    if (reply.id === undefined) return;
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  });

  let lastId = 0;
  const send = (message: Fields): void =>
    void child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  async function request(method: string, params: Fields = {}): Promise<Fields> {
    const id = ++lastId;
    const reply = await new Promise<Reply>((done) => {
      if (ended) return done({ error: { message: ended } });
      const timer = setTimeout(
        () => done({ error: { message: `no answer in ${TIMEOUT_MS / 1000} s` } }),
        TIMEOUT_MS,
      );
      waiting.set(id, (value) => {
        clearTimeout(timer);
        done(value);
      });
      send({ id, method, params });
    });
    if (reply.error) throw new Stop(`FAIL  ${method}: ${reply.error.message}`);
    return reply.result ?? {};
  }
  async function call(name: string, input: Fields = {}): Promise<string> {
    const result = await request("tools/call", { name, arguments: input });
    const content = (result.content ?? []) as Array<{ text?: string }>;
    const text = content.map((item) => item.text ?? "").join("\n");
    if (result.isError) throw new Stop(`FAIL  ${name}: ${text.slice(0, 600)}`);
    return `${text}\n${JSON.stringify(result.structuredContent ?? {})}`;
  }

  try {
    const hello = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "openpcb-preflight", version: "1" },
    });
    pass("The bridge answers");
    const length = String(hello.instructions ?? "").length;
    check(
      length > 0 && length <= 2048,
      `Instructions reach the client (${length} characters)`,
      "Claude Code cuts them at 2048 characters. This bridge may be an old build.",
    );
    send({ method: "notifications/initialized" });

    const { tools } = (await request("tools/list")) as {
      tools?: Array<{ name: string }>;
    };
    const names = (tools ?? []).map((tool) => tool.name);
    check(
      names.includes("designer_list_designs"),
      `The app offers ${names.length} tools`,
      "Switch on Settings → Assistant → Enable MCP server.",
    );
    await call("designer_list_designs");
    pass("Designs can be read");
    const canWrite = names.includes("designer_create_design");
    console.log(`INFO  "Allow writes from MCP clients" is ${canWrite ? "on" : "off"}`);
    if (!write) return;

    check(
      canWrite,
      "Write tools are offered",
      "Switch on Settings → Assistant → Allow writes from MCP clients.",
    );
    const run = Date.now().toString(36);
    const created = await call("designer_create_design", {
      name: `MCP preflight ${run}`,
      action_id: `create_preflight_${run}`,
    });
    const designId = /"designId":\s*"([^"]+)"/.exec(created)?.[1];
    check(
      designId !== undefined,
      `Created the design "MCP preflight ${run}"`,
      `The result names no design: ${created.slice(0, 400)}`,
    );
    const found = await call("library_search_components", { limit: 1 });
    const componentId = /"(?:componentId|id)":\s*"([^"]+)"/.exec(found)?.[1];
    check(
      componentId !== undefined,
      "The library has a component to place",
      "Install the component library in OpenPCB first.",
    );
    await call("designer_place_components", {
      designId,
      action_id: `place_preflight_${designId}`,
      components: [{ componentId, quantity: 1 }],
    });
    const summary = await call("designer_get_design_summary", { designId });
    const reference = /"reference":\s*"([^"]+)"/.exec(summary)?.[1];
    check(
      reference !== undefined,
      `Placed ${reference ?? "a part"}, without an approval`,
      `The design has no part: ${summary.slice(0, 400)}`,
    );
    const deletion = await call("designer_propose_schematic_deletions", {
      designId,
      action_id: `delete_preflight_${designId}`,
      title: `Delete ${reference}`,
      summary: "Preflight check of the approval card",
      entities: [{ entityId: reference, entityKind: "part" }],
    });
    check(
      deletion.includes("pending") &&
        (await call("designer_get_design_summary", { designId })).includes(
          `"${reference}"`,
        ),
      `The deletion of ${reference} waits for your approval`,
      `It was not held back: ${deletion.slice(0, 400)}`,
    );
    console.log(
      `\nNow look at OpenPCB: a card must ask you to delete ${reference}. Decide it, then delete the preflight design.`,
    );
  } finally {
    child.stdin.end();
    setTimeout(() => child.kill(), 2000).unref();
  }
}

main().then(
  () => console.log("\nReady for docs/assistant/mcp-smoke-test.md."),
  (error: unknown) => {
    console.error(error instanceof Stop ? error.message : error);
    process.exitCode = 1;
  },
);
