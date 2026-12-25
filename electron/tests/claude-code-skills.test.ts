import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CliEnv, RunResult } from "../src/main/claude-code-cli";
import { createClaudeCodeSetup } from "../src/main/claude-code-setup";
import { installSkills } from "../src/main/claude-code-skills";
import { MARKETPLACE, PLUGIN } from "../src/main/mcp-launcher-content";

const repo = resolve(import.meta.dir, "../..");
const SOURCE = join(repo, "electron/resources/claude-plugin");
const read = (path: string) => readFileSync(join(repo, path), "utf8");

let folder: string;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "openpcb-skills-")); });
afterEach(() => rmSync(folder, { recursive: true, force: true }));

interface State { path: string | null; plugin: { scope: string; enabled: boolean } | null; fail: string; garbled: boolean; calls: string[] }

/** Keeps one folder and one plugin, and answers as Claude Code 2.1.357 does. */
function setup(initial: Partial<State> = {}, options: { dir?: string | null; platform?: NodeJS.Platform; cli?: boolean } = {}) {
  const dir = options.dir === undefined ? "/data/mcp/claude-plugin" : options.dir;
  const platform = options.platform ?? "linux";
  const state: State = { path: null, plugin: null, fail: "", garbled: false, calls: [], ...initial };
  const ok = (output = ""): RunResult => ({ code: 0, output });
  const run = async (_file: string, args: string[]): Promise<RunResult> => {
    if (args[0] === "--version") return ok("2.1.357 (Claude Code)");
    if (args[0] !== "plugin") return { code: 1, output: 'No MCP server named "openpcb".' };
    const command = args.join(" ");
    if (state.fail && command.startsWith(state.fail)) return { code: 1, output: "boom" };
    if (command === "plugin marketplace list --json") return ok(state.garbled ? "[oops" : `a warning\n${JSON.stringify(
      state.path === null ? [] : [{ name: MARKETPLACE, source: "directory", path: state.path }], null, 2)}`);
    if (command === "plugin list --json") return ok(JSON.stringify([{ id: "other@builtin", scope: "user", enabled: true },
      ...(state.plugin ? [{ id: PLUGIN, ...state.plugin }] : [])], null, 2));
    state.calls.push(command);
    if (args[1] === "marketplace" && args[2] === "add") state.path = args[3]!;
    else if (args[1] === "marketplace" && args[2] === "remove") state.path = null;
    else if (args[1] === "install") state.plugin = { scope: "user", enabled: true };
    else if (args[1] === "uninstall") state.plugin = null;
    else return { code: 1, output: "unknown command" };
    return ok();
  };
  const file = platform === "win32" ? "C:\\bin\\claude.exe" : "/bin/claude";
  const cli: CliEnv = { platform, homedir: "/home/u", exists: (path) => options.cli !== false && path === file, readFile: () => null, run,
    env: platform === "win32" ? { Path: "C:\\bin" } : { PATH: "/bin" } };
  const api = createClaudeCodeSetup({ cli, server: () => null, recordFile: () => join(folder, "record.json"), skillsDir: () => dir });
  return { state, api, skills: async () => (await api.status()).skills };
}
const OURS = "/data/mcp/claude-plugin";
const ON = { scope: "user", enabled: true };

describe("adding the skills to Claude Code", () => {
  test("add, see them, add again, remove", async () => {
    const { state, api, skills } = setup();
    expect(await skills()).toBe("none");
    const added = await api.addSkills();
    expect(added.ok).toBe(true);
    expect(added.details).toContain("$ claude plugin install");
    expect(added.details).not.toContain("other@builtin");
    expect(state.calls).toEqual([`plugin marketplace add ${OURS} --scope user`, `plugin install ${PLUGIN} --scope user`]);
    expect(await skills()).toBe("installed");
    expect((await api.addSkills()).ok).toBe(true);
    expect(state.calls).toHaveLength(2);
    expect((await api.removeSkills()).ok).toBe(true);
    expect(state).toMatchObject({ path: null, plugin: null });
    expect(await skills()).toBe("none");
  });

  test("the skills of another copy of OpenPCB are never replaced or removed", async () => {
    const { state, api, skills } = setup({ path: "/elsewhere/claude-plugin", plugin: ON });
    expect(await skills()).toBe("foreign");
    for (const result of [await api.addSkills(), await api.removeSkills()]) {
      expect(result.ok).toBe(false);
      expect(result.message).toContain(`claude plugin marketplace remove ${MARKETPLACE}`);
    }
    expect(state.calls).toEqual([]);
  });

  test("nothing is changed when the answer is not understood", async () => {
    for (const initial of [{ garbled: true }, { fail: "plugin marketplace list" }, { fail: "plugin list" }]) {
      const { state, api, skills } = setup({ path: OURS, plugin: ON, ...initial });
      expect(await skills()).toBe("unknown");
      expect((await api.addSkills()).ok).toBe(false);
      expect((await api.removeSkills()).ok).toBe(false);
      expect(state.calls).toEqual([]);
    }
  });

  test("skills the user switched off stay off, and can be removed", async () => {
    const { state, api, skills } = setup({ path: OURS, plugin: { scope: "user", enabled: false } });
    expect(await skills()).toBe("disabled");
    expect((await api.addSkills()).ok).toBe(true);
    expect(state.calls).toEqual([]);
    expect((await api.removeSkills()).ok).toBe(true);
    expect(state.plugin).toBeNull();
  });

  test("a failed install leaves nothing behind, but keeps a folder that was there before", async () => {
    const fresh = setup({ fail: "plugin install" });
    expect((await fresh.api.addSkills()).ok).toBe(false);
    expect(fresh.state.path).toBeNull();
    const before = setup({ fail: "plugin install", path: OURS });
    expect((await before.api.addSkills()).ok).toBe(false);
    expect(before.state.path).toBe(OURS);
  });

  test("a failed removal is reported, and keeps the folder the skills still need", async () => {
    const { state, api } = setup({ fail: "plugin uninstall", path: OURS, plugin: ON });
    expect((await api.removeSkills()).ok).toBe(false);
    expect(state.path).toBe(OURS);
    const half = setup({ fail: "plugin marketplace remove", path: OURS, plugin: ON });
    const result = await half.api.removeSkills();
    expect(result.ok).toBe(false);
    expect(result.message).toContain("still lists the folder");
  });

  test("Windows paths are compared without case", async () => {
    const windows = { dir: "C:\\Data\\mcp\\claude-plugin", platform: "win32" as const };
    expect(await setup({ path: "c:\\data\\MCP\\claude-plugin", plugin: ON }, windows).skills()).toBe("installed");
    expect(await setup({ path: OURS.toUpperCase(), plugin: ON }).skills()).toBe("foreign");
  });

  test("without Claude Code or without the app's folder, nothing runs", async () => {
    const missing = setup({}, { cli: false });
    expect(await missing.skills()).toBe("unknown");
    expect((await missing.api.addSkills()).message).toContain("not found");
    const noFolder = setup({}, { dir: null });
    expect(await noFolder.skills()).toBe("unknown");
    expect((await noFolder.api.addSkills()).ok).toBe(false);
    expect(noFolder.state.calls).toEqual([]);
  });
});

const files = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort();

describe("the copy in the data folder", () => {
  test("an update replaces it completely, and an equal copy is left alone", () => {
    const source = join(folder, "app");
    const target = join(folder, "data", "mcp", "claude-plugin");
    cpSync(SOURCE, source, { recursive: true });
    installSkills(source, target);
    expect(files(target)).toEqual(files(SOURCE));
    const inode = statSync(target).ino;
    installSkills(source, target);
    expect(statSync(target).ino).toBe(inode);

    rmSync(join(source, "openpcb/skills/check-bom"), { recursive: true });
    writeFileSync(join(source, "openpcb/skills/build-circuit/SKILL.md"), "new");
    installSkills(source, target);
    expect(existsSync(join(target, "openpcb/skills/check-bom"))).toBe(false);
    expect(readFileSync(join(target, "openpcb/skills/build-circuit/SKILL.md"), "utf8")).toBe("new");
    expect(readdirSync(join(folder, "data", "mcp"))).toEqual(["claude-plugin"]);
  });
});

describe("a copy that cannot be replaced", () => {
  test("keeps the one that works, and the next launch repairs it", () => {
    const source = join(folder, "app");
    const target = join(folder, "mcp", "claude-plugin");
    const skill = (dir: string) => join(dir, "openpcb/skills/build-circuit/SKILL.md");
    cpSync(SOURCE, source, { recursive: true });
    installSkills(source, target);
    const before = readFileSync(skill(target), "utf8");
    writeFileSync(skill(source), "new");
    const busy = (from: string, to: string) => {
      if (from.endsWith(".new")) throw new Error("EPERM");
      renameSync(from, to);
    };
    expect(() => installSkills(source, target, busy as typeof renameSync)).toThrow("EPERM");
    expect(readFileSync(skill(target), "utf8")).toBe(before);
    installSkills(source, target);
    expect(readFileSync(skill(target), "utf8")).toBe("new");
    expect(readdirSync(join(folder, "mcp"))).toEqual(["claude-plugin"]);
  });

  test("comes back after a crash between the renames, even when the update fails again", () => {
    const target = join(folder, "mcp", "claude-plugin");
    installSkills(SOURCE, target);
    renameSync(target, `${target}.old`);
    expect(() => installSkills(join(folder, "missing"), target)).toThrow();
    expect(files(target)).toEqual(files(SOURCE));
  });
});

describe("what the skills say", () => {
  const names = readdirSync(join(SOURCE, "openpcb/skills"));
  const text = (name: string) => readFileSync(join(SOURCE, "openpcb/skills", name, "SKILL.md"), "utf8");
  const all = names.map(text).join("\n");

  test("every skill has a name and a description that Claude Code can use", () => {
    expect(names.sort()).toEqual(["build-circuit", "check-bom", "connection-help", "lay-out-board", "review-schematic"]);
    for (const name of names) {
      const [, found, description] = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(text(name)) ?? [];
      expect(found).toBe(name);
      expect(description).toContain("Use when");
      expect(description!.includes(": ")).toBe(false);
    }
  });

  test("the manifests name the ids the app uses, and bring no second MCP server", () => {
    const market = JSON.parse(readFileSync(join(SOURCE, ".claude-plugin/marketplace.json"), "utf8"));
    const plugin = JSON.parse(readFileSync(join(SOURCE, "openpcb/.claude-plugin/plugin.json"), "utf8"));
    expect(`${plugin.name}@${market.name}`).toBe(PLUGIN);
    expect(market.plugins.map((item: { name: string }) => item.name)).toEqual([plugin.name]);
    expect(plugin.mcpServers).toBeUndefined();
    expect(existsSync(join(SOURCE, "openpcb/.mcp.json"))).toBe(false);
  });

  test("they name only tools that exist, and the reviews name no write tool", () => {
    const { data } = JSON.parse(read("src/core/backend/tests/fixtures/assistant-parity/catalog.current.json"));
    const known = (list: Array<{ name: string }>) => new Set(list.map((tool) => tool.name));
    const tools = (value: string) => value.match(/\b(?:designer|library|compile|assistant|knowledge|pcb|schematic)_\w+/g) ?? [];
    expect(tools(all).length).toBeGreaterThan(20);
    expect(tools(all).filter((name) => !known(data.mcpWithWrites.tools).has(name))).toEqual([]);
    for (const name of names.filter((item) => item !== "build-circuit" && item !== "lay-out-board"))
      expect(tools(text(name)).filter((tool) => !known(data.mcpReadOnly.tools).has(tool))).toEqual([]);
  });

  test("Settings names the folder to remove when it belongs to another copy", () => {
    expect(read("src/core/frontend/src/settings/panels/ClaudeCodeConnection.tsx")).toContain(`claude plugin marketplace remove ${MARKETPLACE}`);
  });

  test("they quote the app's labels and messages as they are", () => {
    const sources = {
      "src/core/frontend/src/settings/panels/McpSection.tsx": ["Enable MCP server", "Allow writes from MCP clients"],
      "src/core/frontend/src/settings/panels/ClaudeCodeConnection.tsx": ["Connect Claude Code", "Update connection"],
      "src/modules/designer/frontend/pcb/PcbExportDialog.tsx": ["Download ZIP"],
      "src/modules/designer/frontend/pcb/PcbTopToolbar.tsx": ["Export…"],
      "src/modules/assistant/frontend/components/PendingApprovals.tsx": ["Waiting for your approval"],
      "electron/src/mcp-shim/upstream.ts": ["OpenPCB is not running", "MCP server is disabled", "session was reset", "broke during this call",
        "did not answer in time", "too many MCP sessions", "refused the access token", "does not offer MCP"],
      "electron/src/mcp-shim/portfile.ts": ["Update OpenPCB"],
    };
    for (const [path, quotes] of Object.entries(sources)) for (const quote of quotes) {
      expect(all).toContain(quote);
      expect(read(path)).toContain(quote);
    }
  });
});
