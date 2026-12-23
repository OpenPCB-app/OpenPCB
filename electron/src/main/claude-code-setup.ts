/**
 * One-click "Connect Claude Code": registers the stdio bridge with the user's
 * own `claude` command, at user scope.
 *
 * It only ever replaces or removes an entry that runs exactly what this app
 * registers now or registered before. An entry that merely has the same name
 * belongs to someone else.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  ClaudeCodeActionResult,
  ClaudeCodeStatus,
  RendererClaudeCode,
} from "../../../src/core/contracts/app/mcp-setup.js";
import { locateClaude, runClaude, type Claude, type CliEnv, type RunResult } from "./claude-code-cli.js";
import { addSkills, inspectSkills, removeSkills } from "./claude-code-skills.js";
import { claudeAddArgs, MCP_SERVER_NAME, type StdioServer } from "./mcp-launcher-content.js";

const NO_CLI =
  "Claude Code was not found. Install it and check again, or run the command below in a terminal.";
const NEXT = "Start a new Claude Code session to use it.";
const REMOVE_ARGS = ["mcp", "remove", MCP_SERVER_NAME, "--scope", "user"];

interface RegisteredServer {
  scope: string;
  command: string;
  /** The command prints the arguments joined with spaces. */
  args: string;
  env: Record<string, string>;
}

/** Reads what `claude mcp get` prints; checked with Claude Code 2.1.357. */
export function parseMcpGet(text: string): RegisteredServer {
  const fields: Record<string, string> = {};
  const env: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const field = /^ {2}([A-Z][A-Za-z]*): ?(.*)$/.exec(line);
    const variable = /^ {4}([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (field) fields[field[1]!] = field[2]!.trim();
    else if (variable) env[variable[1]!] = variable[2]!;
  }
  return { scope: fields.Scope ?? "", command: fields.Command ?? "", args: fields.Args ?? "", env };
}

function runs(registered: RegisteredServer, server: StdioServer | null, platform: NodeJS.Platform): boolean {
  if (!server) return false;
  const same = (a: string, b: string) =>
    platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  return (
    same(registered.command, server.command) &&
    same(registered.args, server.args.join(" ")) &&
    // A variable that the user added makes the entry theirs.
    Object.keys(registered.env).length === Object.keys(server.env).length &&
    Object.entries(server.env).every(([key, value]) => registered.env[key] === value)
  );
}

function readRecord(file: string): StdioServer | null {
  try {
    const { command, args, env } = JSON.parse(readFileSync(file, "utf8")) as Partial<StdioServer>;
    const valid = typeof command === "string" && Array.isArray(args) && typeof env === "object" && env !== null;
    return valid ? { command, args, env } : null;
  } catch {
    return null;
  }
}

function writeRecord(file: string, server: StdioServer): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(server, null, 2)}\n`, "utf8");
  renameSync(`${file}.tmp`, file);
}

/**
 * How to remove an entry of someone else. Without a scope the command refuses
 * when there are two, and only finds a project's entry from its folder; this
 * app looks from the home folder.
 */
function removalAdvice(registered: RegisteredServer): string | null {
  const scope = /^(user|local|project)\b/i.exec(registered.scope)?.[1]?.toLowerCase();
  if (!scope) return null;
  const where = scope === "user" ? "run" : "run in your home folder";
  return `${where}: claude mcp remove ${MCP_SERVER_NAME} --scope ${scope}`;
}

interface Inspection {
  claude: Claude | null;
  connection: ClaudeCodeStatus["connection"];
  /** Set when the entry belongs to someone else. */
  foreign: RegisteredServer | null;
}

export function createClaudeCodeSetup(options: {
  cli: CliEnv;
  /** The entry this app registers now; null when it has none to offer. */
  server: () => StdioServer | null;
  /** Remembers the last registered entry, to recognise it after the app has moved. */
  recordFile: () => string;
  /** The folder with this app's skills; null when there is none. */
  skillsDir: () => string | null;
}): RendererClaudeCode {
  const { cli } = options;

  /** Runs one command after the other, so that two clicks cannot interleave. */
  let queue: Promise<unknown> = Promise.resolve();
  function inTurn<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task);
    queue = result.catch(() => undefined);
    return result;
  }

  function recorder() {
    const lines: string[] = [];
    return {
      async run(claude: Claude, args: string[]): Promise<RunResult> {
        const result = await runClaude(claude.env, claude.path, args);
        // A list that worked says nothing here, and names everything else the user has installed.
        if (args.includes("--json") && result.code === 0) return result;
        lines.push(`$ claude ${args.join(" ")}\n${result.output.slice(0, 2_000)}`);
        return result;
      },
      done: (ok: boolean, message: string): ClaudeCodeActionResult => ({ ok, message, details: lines.join("\n\n") }),
    };
  }

  async function inspect(run: ReturnType<typeof recorder>["run"]): Promise<Inspection> {
    const claude = await locateClaude(cli);
    if (!claude) return { claude, connection: "unknown", foreign: null };
    const found = await run(claude, ["mcp", "get", MCP_SERVER_NAME]);
    if (found.code !== 0) {
      return { claude, connection: /No MCP server/i.test(found.output) ? "none" : "unknown", foreign: null };
    }
    const registered = parseMcpGet(found.output);
    if (!registered.scope) return { claude, connection: "unknown", foreign: null };
    if (/^User\b/i.test(registered.scope)) {
      const server = options.server();
      if (runs(registered, server, cli.platform)) return { claude, connection: "connected", foreign: null };
      if (runs(registered, readRecord(options.recordFile()), cli.platform)) {
        // Without a server of its own, this copy cannot tell that the app has moved.
        return { claude, connection: server ? "outdated" : "connected", foreign: null };
      }
    }
    return { claude, connection: "foreign", foreign: registered };
  }

  function foreignMessage(registered: RegisteredServer): string {
    const { scope, command, args } = registered;
    const advice = removalAdvice(registered);
    const runsWhat = command ? ` It runs: ${[command, args].filter(Boolean).join(" ")}.` : "";
    return `Claude Code already has a server named "${MCP_SERVER_NAME}" that this app did not add (${scope}).${runsWhat}${advice ? ` To use this app instead, ${advice}` : ""}`;
  }

  const changeSkills = (change: typeof addSkills) => () =>
    inTurn(async () => {
      const { run, done } = recorder();
      const claude = await locateClaude(cli);
      return claude ? done(...(await change(run, claude, options.skillsDir()))) : done(false, "Claude Code was not found. Install it and check again.");
    });

  return {
    addSkills: changeSkills(addSkills),
    removeSkills: changeSkills(removeSkills),

    status: () =>
      inTurn(async () => {
        const { run } = recorder();
        const { claude, connection, foreign } = await inspect(run);
        return {
          cliPath: claude?.path ?? null,
          cliVersion: claude?.version ?? null,
          connection,
          removalAdvice: foreign && removalAdvice(foreign),
          skills: claude ? (await inspectSkills(run, claude, options.skillsDir())).skills : "unknown",
        };
      }),

    connect: () =>
      inTurn(async () => {
        const { run, done } = recorder();
        const server = options.server();
        if (!server) return done(false, "This copy of OpenPCB cannot be connected.");
        const { claude, connection, foreign } = await inspect(run);
        if (!claude) return done(false, NO_CLI);
        if (foreign) return done(false, foreignMessage(foreign));
        if (connection === "unknown") return done(false, "Claude Code did not answer as expected, so nothing was changed.");
        if (connection === "connected") {
          writeRecord(options.recordFile(), server);
          return done(true, `Claude Code is already connected. ${NEXT}`);
        }
        if (connection === "outdated" && (await run(claude, REMOVE_ARGS)).code !== 0) {
          return done(false, "Claude Code could not remove the old entry, so nothing was changed.");
        }
        // Written first: an entry that is added but not remembered could not be
        // recognised once the app has moved.
        writeRecord(options.recordFile(), server);
        if ((await run(claude, claudeAddArgs(server))).code !== 0) {
          return done(false, "Claude Code could not add OpenPCB.");
        }
        return done(true, `Connected. Claude Code can use OpenPCB in every project. ${NEXT}`);
      }),

    disconnect: () =>
      inTurn(async () => {
        const { run, done } = recorder();
        const { claude, connection, foreign } = await inspect(run);
        if (!claude) return done(false, NO_CLI);
        if (foreign) return done(false, foreignMessage(foreign));
        if (connection === "unknown") return done(false, "Claude Code did not answer as expected, so nothing was changed.");
        if (connection !== "none" && (await run(claude, REMOVE_ARGS)).code !== 0) {
          return done(false, "Claude Code could not remove OpenPCB.");
        }
        rmSync(options.recordFile(), { force: true });
        return done(true, "Disconnected. Claude Code no longer starts OpenPCB.");
      }),
  };
}
