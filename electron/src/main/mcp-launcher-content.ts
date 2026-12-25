/**
 * How an MCP client starts the stdio bridge. Pure functions without an
 * `electron` import, so Bun tests can check scripts and snippets.
 *
 * A path into the app bundle is not stable: an AppImage mounts at a new
 * `/tmp/.mount_*` on every launch, macOS runs an app opened from a download at
 * a random "translocated" path, and any app can be reinstalled elsewhere. A
 * client's config must survive that, so on macOS and Linux it names
 * `<appData>/mcp/openpcb-mcp`, which the app rewrites on every launch.
 */

import type { McpSnippet } from "../../../src/core/contracts/app/mcp-setup.js";

export type LauncherPlatform = "darwin" | "win32" | "linux";

export function launcherPlatform(platform: NodeJS.Platform): LauncherPlatform {
  return platform === "win32" || platform === "darwin" ? platform : "linux";
}

export type AppLocation =
  | { kind: "installed" | "appimage"; exec: string }
  /** macOS runs the app from a path that disappears when it quits. */
  | { kind: "translocated"; exec: string }
  /** A Windows portable build: no path to it can start the bridge. */
  | { kind: "portable" };

export function locateApp(input: {
  platform: LauncherPlatform;
  execPath: string;
  env: Record<string, string | undefined>;
  /** Whether macOS runs this path from a place that disappears. */
  isTemporary: (path: string) => boolean;
}): AppLocation {
  // Every program started from an AppImage inherits its variables, so they only
  // count when this app runs from that AppImage's mount.
  const mount = input.env.APPDIR?.replace(/\/+$/, "");
  if (input.platform === "linux" && input.env.APPIMAGE && mount && input.execPath.startsWith(`${mount}/`)) {
    return { kind: "appimage", exec: input.env.APPIMAGE };
  }
  // The portable .exe is a wrapper that unpacks the app, runs it without
  // passing stdin or stdout on, and deletes it again.
  if (input.platform === "win32" && input.env.PORTABLE_EXECUTABLE_FILE) {
    return { kind: "portable" };
  }
  if (input.platform === "darwin" && input.isTemporary(input.execPath)) {
    return { kind: "translocated", exec: input.execPath };
  }
  return { kind: "installed", exec: input.execPath };
}

export function locationNotice(kind: AppLocation["kind"]): string | null {
  if (kind === "portable") {
    return "The portable version of OpenPCB cannot be started by Claude Code. Install OpenPCB with the setup program to connect it.";
  }
  if (kind === "translocated") {
    return "OpenPCB is running from a temporary location. Move it to the Applications folder and open it from there, so that Claude Code can keep finding it.";
  }
  return null;
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Runs the bridge on the app's own binary as Node, or on a system Node if the app is gone. */
export function posixLauncher(input: { exec: string; shimPath: string; appImage: boolean }): string {
  // An AppImage puts --no-sandbox before the arguments when the system has no
  // user namespaces, and Node refuses to start with it. The AppImage leaves
  // the arguments alone when the flag is already there, and after the script
  // Node ignores it.
  const flag = input.appImage ? " --no-sandbox" : "";
  return `#!/bin/sh
# openpcb-mcp: stdio MCP bridge into the running OpenPCB app.
# OpenPCB rewrites this file on every launch. Point MCP clients at it.
set -eu
app=${shQuote(input.exec)}
shim=${shQuote(input.shimPath)}
if [ -x "$app" ]; then
  exec env ELECTRON_RUN_AS_NODE=1 "$app" "$shim"${flag}
fi
if command -v node >/dev/null 2>&1; then
  exec node "$shim"
fi
echo "openpcb-mcp: OpenPCB is no longer at $app. Start OpenPCB once to repair this launcher." >&2
exit 1
`;
}

/** The app that a launcher written by `posixLauncher` starts. */
export function launcherApp(script: string): string | null {
  return /^app='(.*)'$/m.exec(script)?.[1]?.replaceAll(`'\\''`, "'") ?? null;
}

/** An MCP client's entry for a stdio server. */
export interface StdioServer {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * Windows has no launcher: Node does not start a `.cmd` without a shell, and a
 * shell would put cmd.exe's quoting rules between the client and every path.
 * The app's binary is registered itself, and Settings offers an update when
 * the app has moved.
 */
export function stdioServer(
  platform: LauncherPlatform,
  paths: { exec: string; shimPath: string; launcherPath: string },
): StdioServer {
  return platform === "win32"
    ? { command: paths.exec, args: [paths.shimPath], env: { ELECTRON_RUN_AS_NODE: "1" } }
    : { command: paths.launcherPath, args: [], env: {} };
}

export const MCP_SERVER_NAME = "openpcb";

/** The plugin with this app's skills, in the marketplace that `resources/claude-plugin` is. */
export const MARKETPLACE = "openpcb-desktop";
export const PLUGIN = `openpcb@${MARKETPLACE}`;

/**
 * Arguments of `claude` that register the server for every project.
 *
 * `-e` takes any number of values, so an option must follow it. With the name
 * in that place, PowerShell would break the command: it removes `--` when
 * `claude` is a script, and `-e` would then take the server's path as a value.
 */
export function claudeAddArgs(server: StdioServer): string[] {
  const env = Object.entries(server.env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  return ["mcp", "add", ...env, "--scope", "user", MCP_SERVER_NAME, "--", server.command, ...server.args];
}

function shellWord(platform: LauncherPlatform, value: string): string {
  if (/^[A-Za-z0-9_./:\\@=-]+$/.test(value) && (platform === "win32" || !value.includes("\\"))) return value;
  return platform === "win32" ? `'${value.replace(/'/g, "''")}'` : shQuote(value);
}

/** Commands of `codex` that add the server and, when this app has them, the skills. Checked with codex-cli 0.180.0. */
function codexCommands(server: StdioServer, skillsDir: string | null): string[][] {
  const env = Object.entries(server.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
  const add = ["codex", "mcp", "add", MCP_SERVER_NAME, ...env, "--", server.command, ...server.args];
  if (!skillsDir) return [add];
  return [add, ["codex", "plugin", "marketplace", "add", skillsDir], ["codex", "plugin", "add", PLUGIN]];
}

export function mcpSnippets(
  platform: LauncherPlatform,
  server: StdioServer,
  skillsDir: string | null = null,
): McpSnippet[] {
  const { command, args, env } = server;
  const entry = { command, args, ...(Object.keys(env).length > 0 ? { env } : {}) };
  const line = (words: string[]) => words.map((word) => shellWord(platform, word)).join(" ");
  const terminal = platform === "win32" ? "PowerShell" : "a terminal";
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      hint: `Adds OpenPCB for every project. Run it in ${terminal}.`,
      value: line(["claude", ...claudeAddArgs(server)]),
    },
    {
      id: "codex",
      label: "Codex",
      hint: `Adds OpenPCB${skillsDir ? " and its skills" : ""} for every project. Run it in ${terminal}${skillsDir ? ", and again after an update of OpenPCB" : ""}.`,
      value: codexCommands(server, skillsDir).map(line).join("\n"),
    },
    {
      id: "claude-desktop",
      label: "Claude Desktop",
      hint: "Merge into claude_desktop_config.json, then restart Claude Desktop.",
      value: JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: entry } }, null, 2),
    },
  ];
}
