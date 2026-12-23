/**
 * The skills for Claude Code that come with this app, as a plugin in a local
 * folder. Claude Code reads such a plugin from the folder itself (checked with
 * 2.1.357), so the app only has to keep the folder up to date.
 *
 * The plugin has no MCP server of its own: that would be a second entry next to
 * the one that Connect makes.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import type { ClaudeCodeSkills } from "../../../src/core/contracts/app/mcp-setup.js";
import type { Claude, RunResult } from "./claude-code-cli.js";

export const MARKETPLACE = "openpcb-desktop";
export const PLUGIN = `openpcb@${MARKETPLACE}`;

type Run = (claude: Claude, args: string[]) => Promise<RunResult>;

function contents(dir: string): string {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return JSON.stringify(
    files
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [path.relative(dir, file), readFileSync(file, "utf8")]),
  );
}

const remove = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 3 });

/**
 * Copies the plugin out of the app, whose own path can change. Leaves an equal
 * copy alone, and keeps the old one when it cannot be replaced: Claude Code
 * loads no skills at all from a folder that is missing.
 */
export function installSkills(source: string, dir: string, rename = renameSync): void {
  const fresh = `${dir}.new`;
  const old = `${dir}.old`;
  // The app ended between the two renames below.
  if (!existsSync(dir) && existsSync(old)) rename(old, dir);
  if (existsSync(dir) && contents(dir) === contents(source)) return;
  remove(fresh);
  mkdirSync(path.dirname(dir), { recursive: true });
  cpSync(source, fresh, { recursive: true });
  if (existsSync(dir)) {
    remove(old);
    rename(dir, old);
  }
  try {
    rename(fresh, dir);
  } catch (error) {
    if (existsSync(old)) rename(old, dir);
    throw error;
  }
  remove(old);
}

function parseList(result: RunResult): Array<Record<string, unknown>> | null {
  if (result.code !== 0) return null;
  try {
    // A warning can be printed before the list.
    const list: unknown = JSON.parse(result.output.slice(Math.max(0, result.output.search(/^\[/m))));
    return Array.isArray(list) ? (list as Array<Record<string, unknown>>) : null;
  } catch {
    return null;
  }
}

interface SkillsState {
  skills: ClaudeCodeSkills;
  /** Whether Claude Code knows this app's folder. */
  known: boolean;
}

export async function inspectSkills(run: Run, claude: Claude, dir: string | null): Promise<SkillsState> {
  if (!dir) return { skills: "unknown", known: false };
  const [folders, plugins] = (
    await Promise.all([
      run(claude, ["plugin", "marketplace", "list", "--json"]),
      run(claude, ["plugin", "list", "--json"]),
    ])
  ).map(parseList);
  if (!folders || !plugins) return { skills: "unknown", known: false };

  const folder = folders.find((entry) => entry.name === MARKETPLACE);
  if (!folder) return { skills: "none", known: false };
  const same = (a: string, b: string) =>
    claude.env.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (!same(String(folder.path), dir)) return { skills: "foreign", known: false };
  const plugin = plugins.find((entry) => entry.id === PLUGIN && entry.scope === "user");
  return { skills: !plugin ? "none" : plugin.enabled === false ? "disabled" : "installed", known: true };
}

const FOREIGN = `Claude Code already has skills of another copy of OpenPCB. To use these instead, first run: claude plugin marketplace remove ${MARKETPLACE}`;
const UNKNOWN = "Claude Code did not answer as expected, so nothing was changed.";

export async function addSkills(run: Run, claude: Claude, dir: string | null): Promise<[ok: boolean, message: string]> {
  const { skills, known } = await inspectSkills(run, claude, dir);
  if (skills === "foreign") return [false, FOREIGN];
  if (skills === "unknown" || !dir) return [false, UNKNOWN];
  if (skills !== "none") return [true, "Claude Code already has the skills."];
  if (!known && (await run(claude, ["plugin", "marketplace", "add", dir, "--scope", "user"])).code !== 0) {
    return [false, "Claude Code could not add the skills."];
  }
  if ((await run(claude, ["plugin", "install", PLUGIN, "--scope", "user"])).code !== 0) {
    if (!known) await run(claude, ["plugin", "marketplace", "remove", MARKETPLACE, "--scope", "user"]);
    return [false, "Claude Code could not add the skills."];
  }
  return [true, "Skills added. Start a new Claude Code session to use them."];
}

export async function removeSkills(run: Run, claude: Claude, dir: string | null): Promise<[ok: boolean, message: string]> {
  const { skills, known } = await inspectSkills(run, claude, dir);
  if (skills === "foreign") return [false, FOREIGN];
  if (skills === "unknown") return [false, UNKNOWN];
  if (skills !== "none" && (await run(claude, ["plugin", "uninstall", PLUGIN, "--scope", "user"])).code !== 0) {
    return [false, "Claude Code could not remove the skills."];
  }
  if (known && (await run(claude, ["plugin", "marketplace", "remove", MARKETPLACE, "--scope", "user"])).code !== 0) {
    return [false, "The skills are removed, but Claude Code still lists the folder they came from."];
  }
  return [true, "Skills removed."];
}
