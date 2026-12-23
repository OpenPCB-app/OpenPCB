import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claudeCommand, cmdShimTarget, defaultCliEnv, locateClaude, runClaude, runProgram, type CliEnv, type RunOptions, type RunResult } from "../src/main/claude-code-cli";
import { createClaudeCodeSetup, parseMcpGet } from "../src/main/claude-code-setup";
import type { CredentialSender, CredentialTrust } from "../src/main/credential-ipc";
import type { StdioServer } from "../src/main/mcp-launcher-content";
import { registerMcpSetupIpc } from "../src/main/mcp-setup-ipc";

const posix = process.platform !== "win32";
const LAUNCHER: StdioServer = { command: "/home/u/My Data/mcp/openpcb-mcp", args: [], env: {} };
const WINDOWS: StdioServer = { command: "C:\\New\\OpenPCB.exe", args: ["C:\\Data\\mcp\\shim.js"], env: { ELECTRON_RUN_AS_NODE: "1" } };

let folder: string;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "openpcb-claude-")); });
afterEach(() => rmSync(folder, { recursive: true, force: true }));

interface Entry { scope: string; server: StdioServer }

/** Prints what Claude Code 2.1.357 prints for one server. */
function printed({ scope, server }: Entry): string {
  return ["openpcb:", `  Scope: ${scope}`, "  Status: ✔ Connected", "  Type: stdio", `  Command: ${server.command}`,
    ...(server.args.length ? [`  Args: ${server.args.join(" ")}`] : []),
    ...(Object.keys(server.env).length ? ["  Environment:", ...Object.entries(server.env).map(([key, value]) => `    ${key}=${value}`)] : []),
    "", "To remove this server, run: claude mcp remove openpcb -s user"].join("\n");
}
const USER = "User config (available in all your projects)";

/** A `claude` that keeps one server, as the real one does. */
function fakeClaude(entry: Entry | null, platform: NodeJS.Platform = "linux") {
  const state = { entry, calls: [] as string[][], options: [] as RunOptions[], fail: "" };
  const file = platform === "win32" ? "C:\\bin\\claude.exe" : "/fake/bin/claude";
  const run = async (_file: string, args: string[], options: RunOptions): Promise<RunResult> => {
    state.calls.push(args);
    state.options.push(options);
    const command = args.slice(0, 2).join(" ");
    if (state.fail && args.includes(state.fail)) return { code: 1, output: "boom" };
    if (command === "--version") return { code: 0, output: "2.1.357 (Claude Code)" };
    if (command === "mcp get") return state.entry
      ? { code: 0, output: printed(state.entry) }
      : { code: 1, output: 'No MCP server named "openpcb". Run `claude mcp add` to add one.' };
    if (command === "mcp remove") { state.entry = null; return { code: 0, output: "Removed" }; }
    if (command !== "mcp add") return { code: 1, output: "unknown command" };
    if (state.entry) return { code: 1, output: "MCP server openpcb already exists in user config" };
    const [exec, ...rest] = args.slice(args.indexOf("--") + 1);
    const env = args.flatMap((arg, index) => args[index - 1] === "-e" ? [arg.split("=") as [string, string]] : []);
    state.entry = { scope: USER, server: { command: exec!, args: rest, env: Object.fromEntries(env) } };
    return { code: 0, output: "Added" };
  };
  const cli: CliEnv = { platform, homedir: "/home/u", exists: (path) => path === file, readFile: () => null, run,
    env: platform === "win32" ? { Path: "C:\\bin" } : { PATH: "/usr/bin:/fake/bin" } };
  return { state, cli };
}

function setup(cli: CliEnv, server: StdioServer | null = LAUNCHER) {
  const recordFile = join(folder, "mcp", "claude-code.json");
  return { recordFile, api: createClaudeCodeSetup({ cli, server: () => server, recordFile: () => recordFile, skillsDir: () => null }) };
}

describe("connecting Claude Code", () => {
  test("connect, see it, connect again, disconnect", async () => {
    const { state, cli } = fakeClaude(null);
    const { api, recordFile } = setup(cli);
    expect(await api.status()).toEqual({ cliPath: "/fake/bin/claude", cliVersion: "2.1.357", connection: "none", removalAdvice: null, skills: "unknown" });
    const connected = await api.connect();
    expect(connected).toMatchObject({ ok: true, details: expect.stringContaining("$ claude mcp add") });
    expect(state.entry).toEqual({ scope: USER, server: LAUNCHER });
    expect((await api.status()).connection).toBe("connected");
    const adds = () => state.calls.filter((args) => args[1] === "add").length;
    expect(await api.connect()).toMatchObject({ ok: true, message: expect.stringContaining("already connected") });
    expect(adds()).toBe(1);
    expect(await api.disconnect()).toMatchObject({ ok: true });
    expect(state.entry).toBeNull();
    expect(existsSync(recordFile)).toBe(false);
    expect((await api.status()).connection).toBe("none");
  });

  test("an app that moved recognises its old entry and replaces it", async () => {
    const { state, cli } = fakeClaude(null, "win32");
    const old = { ...WINDOWS, command: "C:\\Old\\OpenPCB.exe" };
    await setup(cli, old).api.connect();
    const { api, recordFile } = setup(cli, WINDOWS);
    expect((await api.status()).connection).toBe("outdated");
    expect(await api.connect()).toMatchObject({ ok: true });
    expect(state.entry?.server).toEqual(WINDOWS);
    expect(JSON.parse(readFileSync(recordFile, "utf8"))).toEqual(WINDOWS);
  });

  test("an entry of someone else is never replaced or removed", async () => {
    const others: Entry[] = [
      { scope: USER, server: { ...LAUNCHER, command: "/usr/bin/openpcb-mcp" } },
      { scope: USER, server: { ...LAUNCHER, args: ["--extra"] } },
      { scope: USER, server: { ...LAUNCHER, env: { OPENPCB_MCP_INSTANCE: "mine" } } },
      { scope: "Local config (private to you in this project)", server: LAUNCHER },
      { scope: "Project config (shared via .mcp.json)", server: LAUNCHER },
    ];
    for (const entry of others) {
      const { state, cli } = fakeClaude(entry);
      const { api } = setup(cli);
      expect((await api.status()).connection).toBe("foreign");
      expect(await api.connect()).toMatchObject({ ok: false, message: expect.stringContaining("did not add") });
      expect(await api.disconnect()).toMatchObject({ ok: false });
      expect(state.entry).toEqual(entry);
      expect(state.calls.every((args) => args[0] === "--version" || args[1] === "get")).toBe(true);
    }
  });

  test("the advice names the scope, because the command refuses or misses the entry without it", async () => {
    const advice = async (scope: string) => {
      const { api } = setup(fakeClaude({ scope, server: { ...LAUNCHER, command: "/other" } }).cli);
      const { removalAdvice } = await api.status();
      if (removalAdvice) expect((await api.connect()).message).toContain(removalAdvice);
      return removalAdvice;
    };
    expect(await advice(USER)).toBe("run: claude mcp remove openpcb --scope user");
    expect(await advice("Local config (private to you in this project)"))
      .toBe("run in your home folder: claude mcp remove openpcb --scope local");
    expect(await advice("Managed config")).toBeNull();
  });

  test("Windows ignores the case of a path, but not a missing variable", async () => {
    const connection = async (server: StdioServer) =>
      (await setup(fakeClaude({ scope: USER, server }, "win32").cli, WINDOWS).api.status()).connection;
    expect(await connection({ ...WINDOWS, command: WINDOWS.command.toUpperCase() })).toBe("connected");
    expect(await connection({ ...WINDOWS, env: {} })).toBe("foreign");
  });

  test("a copy without a launcher does not claim that the app has moved, and can disconnect it", async () => {
    const { state, cli } = fakeClaude(null);
    await setup(cli).api.connect();
    const { api } = setup(cli, null);
    expect((await api.status()).connection).toBe("connected");
    expect(await api.disconnect()).toMatchObject({ ok: true });
    expect(state.entry).toBeNull();
  });

  test("an entry that was added by hand is remembered once the user connects", async () => {
    const { cli } = fakeClaude({ scope: USER, server: LAUNCHER });
    const { api, recordFile } = setup(cli);
    await api.connect();
    expect(JSON.parse(readFileSync(recordFile, "utf8"))).toEqual(LAUNCHER);
  });

  test("an old entry that cannot be removed stays, and stays remembered", async () => {
    const { state, cli } = fakeClaude(null, "win32");
    const old = { ...WINDOWS, command: "C:\\Old\\OpenPCB.exe" };
    await setup(cli, old).api.connect();
    state.fail = "remove";
    const { api, recordFile } = setup(cli, WINDOWS);
    expect(await api.connect()).toMatchObject({ ok: false, message: expect.stringContaining("nothing was changed") });
    expect(state.entry?.server).toEqual(old);
    expect(JSON.parse(readFileSync(recordFile, "utf8"))).toEqual(old);
  });

  test("an answer it does not understand changes nothing", async () => {
    for (const answer of [{ code: null, output: "No answer within 45 seconds." }, { code: 0, output: "a new format" }, { code: 1, output: "Invalid config" }]) {
      const { state, cli } = fakeClaude(null);
      const api = setup({ ...cli, run: async (file, args, options) => args[1] === "get" ? answer : cli.run(file, args, options) }).api;
      expect((await api.status()).connection).toBe("unknown");
      expect(await api.connect()).toMatchObject({ ok: false, details: expect.stringContaining(answer.output) });
      expect(await api.disconnect()).toMatchObject({ ok: false });
      expect(state.calls.some((args) => args[1] === "add" || args[1] === "remove")).toBe(false);
    }
  });

  test("a refused step is reported as failed", async () => {
    const adding = fakeClaude(null);
    adding.state.fail = "add";
    expect(await setup(adding.cli).api.connect()).toMatchObject({ ok: false, details: expect.stringContaining("boom") });
    const removing = fakeClaude({ scope: USER, server: LAUNCHER });
    removing.state.fail = "remove";
    const { api, recordFile } = setup(removing.cli);
    await api.connect();
    expect(await api.disconnect()).toMatchObject({ ok: false });
    expect(existsSync(recordFile)).toBe(true);
  });

  test("two clicks run one after the other", async () => {
    const { state, cli } = fakeClaude(null);
    const { api } = setup(cli);
    const results = await Promise.all([api.connect(), api.connect(), api.disconnect()]);
    expect(results.map((result) => result.ok)).toEqual([true, true, true]);
    expect(state.calls.filter((args) => args[1] === "add")).toHaveLength(1);
    expect(state.entry).toBeNull();
  });

  test("without Claude Code or without a path to start, it says so", async () => {
    const { cli } = fakeClaude(null);
    const missing = setup({ ...cli, exists: () => false }).api;
    expect(await missing.status()).toEqual({ cliPath: null, cliVersion: null, connection: "unknown", removalAdvice: null, skills: "unknown" });
    expect(await missing.connect()).toMatchObject({ ok: false, message: expect.stringContaining("not found") });
    expect(await setup(cli, null).api.connect()).toMatchObject({ ok: false, message: expect.stringContaining("cannot be connected") });
  });

  test("reads arguments and variables, which the command leaves out when there are none", () => {
    expect(parseMcpGet(printed({ scope: USER, server: WINDOWS }))).toEqual({ scope: USER, command: WINDOWS.command, args: WINDOWS.args[0]!, env: WINDOWS.env });
    expect(parseMcpGet(printed({ scope: USER, server: LAUNCHER }))).toEqual({ scope: USER, command: LAUNCHER.command, args: "", env: {} });
  });
});

describe("running the claude command", () => {
  test("it gets the user's environment, without what this app set for its own backend", async () => {
    const { state, cli } = fakeClaude(null);
    const env = { ...cli.env, LANG: "sk_SK", OPENPCB_MCP_TOKEN: "secret", OPENPCB_DB_PATH: "/x", APP_DATA_DIR: "/x", PORT: "0", HOST: "127.0.0.1", NODE_ENV: "production" };
    await runClaude({ ...cli, env }, "/nvm/v24/bin/claude", ["--version"]);
    expect(state.options[0]).toMatchObject({ cwd: "/home/u" });
    expect(state.options[0]!.env).toEqual({ LANG: "sk_SK", PATH: "/nvm/v24/bin:/usr/bin:/fake/bin" });
  });

  test("Windows keeps one PATH variable, whatever its case", async () => {
    const { state, cli } = fakeClaude(null, "win32");
    await runClaude(cli, "C:\\npm\\claude.exe", ["--version"]);
    expect(state.options[0]!.env).toEqual({ Path: "C:\\npm;C:\\bin" });
  });

  test("a version manager's claude is found through the login shell, last", async () => {
    const asked: string[] = [];
    const cli: CliEnv = { platform: "darwin", env: { PATH: "/usr/bin:relative", SHELL: "/bin/zsh" }, homedir: "/Users/u", readFile: () => null,
      exists: (file) => file === "/Users/u/.nvm/bin/claude" || file === "relative/claude",
      run: async (file) => {
        if (file !== "/bin/zsh") return { code: 0, output: "2.1.357 (Claude Code)" };
        asked.push(file);
        return { code: 0, output: "Welcome!\n/not/there\n/Users/u/.nvm/bin/claude\n\nOPENPCB_PATH=/Users/u/.nvm/bin:/usr/bin\n" };
      } };
    expect((await locateClaude(cli))?.path).toBe("/Users/u/.nvm/bin/claude");
    expect((await locateClaude({ ...cli, exists: (file) => file === "/opt/homebrew/bin/claude" }))?.path).toBe("/opt/homebrew/bin/claude");
    expect(asked).toEqual(["/bin/zsh"]);
  });

  test("a .cmd is replaced by the program it wraps, or not run at all", () => {
    const npmScript = '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n';
    const npmExe = '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n';
    const pnpm = '@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\global\\5\\claude-code\\cli.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\global\\5\\claude-code\\cli.js" %*\r\n)';
    expect(cmdShimTarget(npmScript)).toBe("node_modules\\@anthropic-ai\\claude-code\\cli.js");
    expect(cmdShimTarget(npmExe)).toBe("node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe");
    expect(cmdShimTarget(pnpm)).toBe("global\\5\\claude-code\\cli.js");
    const cli = (content: string, files: string[]): CliEnv => ({ platform: "win32", env: { PATH: "C:\\nodejs" }, homedir: "C:\\u",
      exists: (file) => files.includes(file), readFile: () => content, run: async () => ({ code: 0, output: "" }) });
    const npm = "C:\\npm\\claude.cmd";
    const target = "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
    expect(claudeCommand(cli(npmScript, [target, "C:\\nodejs\\node.exe"]), npm)).toEqual(["C:\\nodejs\\node.exe", target]);
    expect(claudeCommand(cli(npmScript, [target]), npm)).toBeNull();
    expect(claudeCommand(cli("volta run %~n0 %*", []), npm)).toBeNull();
  });
});

describe.if(posix)("a claude that needs a program from the shell's PATH", () => {
  const executable = (path: string, body: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    chmodSync(path, 0o755);
  };

  test("runs with that PATH, whether the app or the shell found it", async () => {
    executable(join(folder, "tools/asdf"), "#!/bin/sh\necho '2.1.357 (Claude Code)'\n");
    const profile = (dirs: string) => executable(join(folder, "shell"),
      `#!/bin/sh\nPATH=${dirs}:$PATH\necho Welcome\neval "$2"\n`);
    const cli: CliEnv = { ...defaultCliEnv(), homedir: folder, env: { PATH: "/usr/bin:/bin", SHELL: join(folder, "shell") } };

    // Found in a known place, but it does not run with the app's PATH.
    const known = join(folder, ".local/bin/claude");
    executable(known, "#!/bin/sh\nexec asdf exec claude\n");
    profile(`${folder}/tools`);
    expect(await locateClaude(cli)).toMatchObject({ path: known, version: "2.1.357" });

    // Only the shell knows the place.
    const shims = join(folder, "shims/claude");
    renameSync(known, join(folder, "moved"));
    executable(shims, "#!/bin/sh\nexec asdf exec claude\n");
    profile(`${folder}/shims:${folder}/tools`);
    const claude = await locateClaude(cli);
    expect(claude).toMatchObject({ path: shims, version: "2.1.357" });
    expect((await runClaude(claude!.env, claude!.path, ["mcp", "list"])).code).toBe(0);
  });
});

describe.if(posix)("a program that does not end", () => {
  const options = { env: { PATH: process.env.PATH }, cwd: "/", timeoutMs: 400 };

  test("is stopped with its children, also when it ignores a polite request", async () => {
    const started = performance.now();
    const result = await runProgram("/bin/sh", ["-c", "trap '' TERM; echo $$; sleep 30 & echo $!; wait; sleep 30"], options);
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(result.code).toBeNull();
    expect(result.output).toContain("No answer within 0.4 seconds");
    await Bun.sleep(100);
    for (const pid of result.output.split("\n").slice(0, 2)) {
      const state = existsSync(`/proc/${pid}/stat`) ? readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[2] : "gone";
      expect(["gone", "Z"]).toContain(state!);
    }
  });

  test("a missing program and a normal end are told apart", async () => {
    expect((await runProgram("/no/such/claude", [], options)).code).toBeNull();
    expect(await runProgram("/bin/sh", ["-c", "echo out; echo err >&2; exit 3"], options)).toMatchObject({ code: 3, output: expect.stringContaining("err") });
  });
});

describe("who may ask", () => {
  const frame = { url: "http://127.0.0.1:1420/settings" };
  const sender = { mainFrame: frame, isDestroyed: () => false };
  const trust: CredentialTrust = { mainContents: () => sender, rendererOrigin: () => "http://127.0.0.1:1420" };

  test("only the app's own page gets the token or runs anything", async () => {
    const handlers = new Map<string, (event: CredentialSender, ...args: unknown[]) => unknown>();
    const calls: string[] = [];
    const answer = { ok: true, message: "", details: "" };
    registerMcpSetupIpc({ handle: (channel, listener) => { handlers.set(channel, listener); } }, trust,
      () => { calls.push("config"); return { snippets: [], canConnect: true, notice: null, url: null, token: "secret" }; },
      { status: async () => { calls.push("status"); return { cliPath: null, cliVersion: null, connection: "none", removalAdvice: null, skills: "none" }; },
        connect: async () => { calls.push("connect"); return answer; }, disconnect: async () => { calls.push("disconnect"); return answer; },
        addSkills: async () => { calls.push("add-skills"); return answer; }, removeSkills: async () => { calls.push("remove-skills"); return answer; } });
    expect([...handlers.keys()]).toEqual(["mcp:config", "mcp:claude-code:status", "mcp:claude-code:connect", "mcp:claude-code:disconnect",
      "mcp:claude-code:add-skills", "mcp:claude-code:remove-skills"]);
    const strangers: CredentialSender[] = [
      { sender: { ...sender }, senderFrame: frame },
      { sender, senderFrame: { url: frame.url } },
      { sender, senderFrame: null },
    ];
    for (const handler of handlers.values()) {
      for (const stranger of strangers) expect(() => handler(stranger)).toThrow();
    }
    frame.url = "https://evil.test/";
    for (const handler of handlers.values()) expect(() => handler({ sender, senderFrame: frame })).toThrow();
    expect(calls).toEqual([]);
    frame.url = "http://127.0.0.1:1420/";
    for (const handler of handlers.values()) await handler({ sender, senderFrame: frame });
    expect(calls).toEqual(["config", "status", "connect", "disconnect", "add-skills", "remove-skills"]);
  });
});
