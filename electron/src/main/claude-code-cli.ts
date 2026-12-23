/**
 * Finds and runs the user's own `claude` command. No `electron` import, and
 * everything that touches the system is injected, so tests can use a fake.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface RunResult {
  /** Null when the program could not start or ran out of time. */
  code: number | null;
  output: string;
}

export interface RunOptions {
  env: Record<string, string | undefined>;
  cwd: string;
  timeoutMs: number;
}

export interface CliEnv {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  homedir: string;
  exists(file: string): boolean;
  readFile(file: string): string | null;
  run(file: string, args: string[], options: RunOptions): Promise<RunResult>;
}

const MAX_OUTPUT = 256 * 1024;

/**
 * Settles at the deadline whatever the program does. An interactive shell
 * ignores SIGTERM, and a daemon that a shell profile starts can hold the
 * output open after the shell has ended.
 */
export function runProgram(file: string, args: string[], options: RunOptions): Promise<RunResult> {
  return new Promise((resolve) => {
    // Its own process group: it can be stopped with its children, and an
    // interactive shell cannot take over the terminal the app started from.
    const group = process.platform !== "win32";
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: group,
      windowsHide: true,
    });
    let output = "";
    const append = (chunk: string) => {
      output = (output + chunk).slice(0, MAX_OUTPUT);
    };
    child.stdout.setEncoding("utf8").on("data", append);
    child.stderr.setEncoding("utf8").on("data", append);

    const finish = (code: number | null, note = "") => {
      clearTimeout(deadline);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, output: `${output}${note}`.trim() });
    };
    const deadline = setTimeout(() => {
      try {
        if (group && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // It ended on its own in the meantime.
      }
      finish(null, `\nNo answer within ${options.timeoutMs / 1000} seconds.`);
    }, options.timeoutMs);
    child.on("error", (error) => finish(null, `\n${error.message}`));
    child.on("close", (code) => finish(code));
  });
}

export function defaultCliEnv(): CliEnv {
  return {
    platform: process.platform,
    env: process.env,
    homedir: homedir(),
    exists: existsSync,
    readFile: (file) => {
      try {
        return readFileSync(file, "utf8");
      } catch {
        return null;
      }
    },
    run: runProgram,
  };
}

function pathApi(env: CliEnv): path.PlatformPath {
  return env.platform === "win32" ? path.win32 : path.posix;
}

/** Windows spells it `Path`, and only the real `process.env` ignores the case. */
function pathKey(env: CliEnv): string {
  return Object.keys(env.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
}

function pathDirs(env: CliEnv): string[] {
  return (env.env[pathKey(env)] ?? "").split(pathApi(env).delimiter).filter(Boolean);
}

/**
 * The environment for the command. The variables this app sets for its own
 * backend, the MCP token among them, are none of its business. Its own folder
 * goes first in PATH: an app started from the Dock does not have the user's
 * shell PATH, and an npm `claude` needs the `node` that lies next to it.
 */
function childEnv(env: CliEnv, cli: string | null): Record<string, string | undefined> {
  const appOnly = /^(OPENPCB_.*|APP_DATA_DIR|ELECTRON_RUN_AS_NODE|HOST|NODE_ENV|PORT)$/;
  const result = Object.fromEntries(Object.entries(env.env).filter(([key]) => !appOnly.test(key)));
  if (cli) {
    const p = pathApi(env);
    result[pathKey(env)] = [p.dirname(cli), ...pathDirs(env)].join(p.delimiter);
  }
  return result;
}

/** A `claude` command, and the environment it runs in. */
export interface Claude {
  path: string;
  /** Null when it did not run. */
  version: string | null;
  env: CliEnv;
}

async function claudeAt(path: string, env: CliEnv): Promise<Claude> {
  const { code, output } = await runClaude(env, path, ["--version"]);
  return { path, env, version: code === 0 ? (/^\d[\w.-]*/m.exec(output)?.[0] ?? null) : null };
}

/** What a terminal would run: version managers only add themselves to PATH in a shell profile. */
async function askLoginShell(env: CliEnv): Promise<{ path: string | null; env: CliEnv }> {
  const shell = await env.run(env.env.SHELL || "/bin/sh",
    ["-ilc", `command -v claude; printf '\\nOPENPCB_PATH=%s\\n' "$PATH"`],
    { env: childEnv(env, null), cwd: env.homedir, timeoutMs: 5_000 });
  const lines = shell.output.split("\n").map((line) => line.trim()).reverse();
  const shellPath = /^OPENPCB_PATH=(.+)$/m.exec(lines.join("\n"))?.[1] ?? "";
  const dirs = [...new Set([...shellPath.split(":").filter(Boolean), ...pathDirs(env)])];
  return {
    path: lines.find((line) => line.startsWith("/") && env.exists(line)) ?? null,
    env: { ...env, env: { ...env.env, [pathKey(env)]: dirs.join(":") } },
  };
}

export async function locateClaude(env: CliEnv): Promise<Claude | null> {
  const p = pathApi(env);
  const windows = env.platform === "win32";
  const home = env.homedir;
  const candidates = [
    ...pathDirs(env).flatMap((dir) =>
      windows ? [p.join(dir, "claude.exe"), p.join(dir, "claude.cmd")] : [p.join(dir, "claude")],
    ),
    ...(windows
      ? [
          p.join(home, ".local", "bin", "claude.exe"),
          p.join(env.env.APPDATA ?? p.join(home, "AppData", "Roaming"), "npm", "claude.cmd"),
        ]
      : [
          p.join(home, ".local", "bin", "claude"),
          p.join(home, ".claude", "local", "claude"),
          "/opt/homebrew/bin/claude",
          "/usr/local/bin/claude",
        ]),
  ];
  const found = candidates.find((candidate) => p.isAbsolute(candidate) && env.exists(candidate));
  const first = found ? await claudeAt(found, env) : null;
  if (first?.version || windows) return first;

  // Not found, or it did not run: it can need a `node` or `asdf` that only the
  // shell's PATH has.
  const shell = await askLoginShell(env);
  const path = shell.path ?? found;
  return path ? claudeAt(path, shell.env) : null;
}

/**
 * The program that an npm or pnpm `.cmd` file runs, relative to its folder.
 * Running that directly keeps every argument out of cmd.exe's parser.
 */
export function cmdShimTarget(content: string): string | null {
  // The line that forwards the arguments, not the check for a bundled node.exe.
  const line = content.split(/\r?\n/).find((text) => text.includes("%*")) ?? "";
  const targets = [...line.matchAll(/"%(?:~dp0|dp0%)\\?([^"%]+\.(?:c?js|mjs|exe))"/gi)].map((match) => match[1]!);
  return targets.find((target) => !/(^|\\)node\.exe$/i.test(target)) ?? null;
}

/** File and leading arguments that start `cli`, or null for a `.cmd` it cannot see through. */
export function claudeCommand(env: CliEnv, cli: string): [string, ...string[]] | null {
  if (!/\.cmd$/i.test(cli)) return [cli];
  const p = path.win32;
  const target = cmdShimTarget(env.readFile(cli) ?? "");
  const program = target && p.join(p.dirname(cli), target);
  if (!program || !env.exists(program)) return null;
  if (/\.exe$/i.test(program)) return [program];
  const node = [p.dirname(cli), ...pathDirs(env)].map((dir) => p.join(dir, "node.exe")).find((file) => env.exists(file));
  return node ? [node, program] : null;
}

export function runClaude(env: CliEnv, cli: string, args: string[]): Promise<RunResult> {
  const command = claudeCommand(env, cli);
  if (!command) return Promise.resolve({ code: null, output: `${cli} cannot be run from here.` });
  const [file, ...prefix] = command;
  return env.run(file, [...prefix, ...args], {
    env: childEnv(env, cli),
    // A server added for one project must not be mistaken for the user's own.
    cwd: env.homedir,
    timeoutMs: 45_000,
  });
}
