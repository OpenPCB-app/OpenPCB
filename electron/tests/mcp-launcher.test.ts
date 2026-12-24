import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { installMcpLauncher, type LauncherInput } from "../src/main/mcp-launcher";
import { launcherApp, locateApp, locationNotice, mcpSnippets, posixLauncher, stdioServer } from "../src/main/mcp-launcher-content";
import { candidatePaths, defaultDiscoveryEnv } from "../src/mcp-shim/portfile";

const posix = process.platform !== "win32";
const TRANSLOCATED = "/private/var/folders/x/AppTranslocation/ABC/d/OpenPCB.app/Contents/MacOS/OpenPCB";
const isTemporary = (path: string) => path.includes("/AppTranslocation/");
let dir: string;

beforeEach(() => {
  // Every character that a careless script would trip over.
  dir = join(mkdtempSync(join(tmpdir(), "openpcb-launcher-")), "it's $HOME & 50% `x`");
  mkdirSync(dir);
});
afterEach(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

function script(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

async function run(command: string[], env: Record<string, string | undefined> = process.env) {
  const child = Bun.spawn(command, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

function install(over: Partial<LauncherInput> = {}) {
  const bundledShim = join(dir, "bundled.js");
  if (!existsSync(bundledShim)) writeFileSync(bundledShim, "// bridge 1");
  return installMcpLauncher({
    dir: join(dir, "data", "mcp"),
    bundledShim,
    platform: "linux",
    execPath: "/opt/OpenPCB/openpcb",
    env: {},
    ...over,
  });
}

describe("which copy of the app a client can start", () => {
  test("an AppImage is started by its own file, not by its temporary mount", () => {
    const env = { APPIMAGE: "/home/u/OpenPCB.AppImage", APPDIR: "/tmp/.mount_x" };
    expect(locateApp({ platform: "linux", execPath: "/tmp/.mount_x/openpcb", env, isTemporary }))
      .toEqual({ kind: "appimage", exec: "/home/u/OpenPCB.AppImage" });
  });

  test("an installed app that was started from another program's AppImage is not that AppImage", () => {
    const env = { APPIMAGE: "/home/u/nvim.appimage", APPDIR: "/tmp/.mount_nvim" };
    for (const execPath of ["/opt/OpenPCB/openpcb", "/tmp/.mount_nvim2/openpcb"]) {
      expect(locateApp({ platform: "linux", execPath, env, isTemporary })).toEqual({ kind: "installed", exec: execPath });
    }
  });

  test("a portable build and a translocated app are told apart, and say what to do", () => {
    const portable = locateApp({ platform: "win32", execPath: "C:\\Temp\\x\\OpenPCB.exe", env: { PORTABLE_EXECUTABLE_FILE: "D:\\OpenPCB.exe" }, isTemporary });
    expect(portable).toEqual({ kind: "portable" });
    expect(locationNotice("portable")).toContain("Install OpenPCB");
    expect(locateApp({ platform: "darwin", execPath: TRANSLOCATED, env: {}, isTemporary }).kind).toBe("translocated");
    expect(locationNotice("translocated")).toContain("Applications folder");
    expect(locationNotice("installed")).toBeNull();
  });
});

describe("installing the launcher", () => {
  test("every launch refreshes the bridge and names the current app; the client's entry stays the same", () => {
    const first = install();
    const launcher = first.server!.command;
    expect(first.server).toEqual({ command: join(dir, "data", "mcp", "openpcb-mcp"), args: [], env: {} });
    expect(readFileSync(launcher, "utf8")).toContain("/opt/OpenPCB/openpcb");
    if (posix) expect(statSync(launcher).mode & 0o777).toBe(0o755);

    writeFileSync(join(dir, "bundled.js"), "// bridge 2");
    const second = install({ execPath: "/usr/lib/openpcb/openpcb" });
    expect(second.server).toEqual(first.server);
    expect(readFileSync(launcher, "utf8")).toContain("/usr/lib/openpcb/openpcb");
    expect(readFileSync(join(dir, "data", "mcp", "shim.cjs"), "utf8")).toBe("// bridge 2");
  });

  test("a translocated app leaves a launcher that names the installed app alone, and replaces a temporary one", () => {
    const installed = join(dir, "OpenPCB");
    writeFileSync(installed, "");
    const launcher = install({ platform: "darwin", execPath: TRANSLOCATED }).server!.command;
    expect(readFileSync(launcher, "utf8")).toContain("AppTranslocation/ABC");
    install({ platform: "darwin", execPath: TRANSLOCATED.replace("ABC", "DEF") });
    expect(readFileSync(launcher, "utf8")).toContain("AppTranslocation/DEF");
    install({ platform: "darwin", execPath: installed });
    expect(install({ platform: "darwin", execPath: TRANSLOCATED }).location).toBe("translocated");
    expect(launcherApp(readFileSync(launcher, "utf8"))).toBe(installed);

    rmSync(installed);
    install({ platform: "darwin", execPath: TRANSLOCATED });
    expect(launcherApp(readFileSync(launcher, "utf8"))).toBe(TRANSLOCATED);
  });

  test("an app on another disk is installed, one inside its disk image is not", () => {
    const execPath = "/Volumes/Work/OpenPCB.app/Contents/MacOS/OpenPCB";
    expect(install({ platform: "darwin", execPath }).location).toBe("installed");
    expect(install({ platform: "darwin", execPath, isTemporary: () => true }).location).toBe("translocated");
  });

  test("Windows names the app itself, and a portable build installs nothing", () => {
    const windows = install({ platform: "win32", execPath: "C:\\Programs\\OpenPCB.exe" });
    expect(windows.server).toEqual({
      command: "C:\\Programs\\OpenPCB.exe",
      args: [join(dir, "data", "mcp", "shim.cjs")],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(existsSync(join(dir, "data", "mcp", "openpcb-mcp"))).toBe(false);
    const portable = install({ dir: join(dir, "portable"), platform: "win32", env: { PORTABLE_EXECUTABLE_FILE: "D:\\OpenPCB.exe" } });
    expect(portable).toEqual({ location: "portable", server: null });
    expect(existsSync(join(dir, "portable"))).toBe(false);
  });
});

describe.if(posix)("running the launcher", () => {
  const report = 'printf "%s|" "node=${ELECTRON_RUN_AS_NODE:-}" "$@"';

  test("starts the app as Node on the bridge, whatever characters the paths have", async () => {
    const exec = script("app", report);
    const shimPath = join(dir, "shim.js");
    const launcher = script("launcher", posixLauncher({ exec, shimPath, appImage: false }).replace("#!/bin/sh\n", ""));
    expect(await run([launcher])).toEqual({ stdout: `node=1|${shimPath}|`, stderr: "", code: 0 });
  });

  test("an AppImage without user namespaces still gets the script before its sandbox flag", async () => {
    // electron-builder's AppRun, reduced to how it treats the arguments.
    const exec = script("app", `have=0
for arg in "$@"; do [ "$arg" = --no-sandbox ] && have=1; done
if [ $have = 0 ]; then set -- --no-sandbox "$@"; fi
${report}`);
    const shimPath = join(dir, "shim.js");
    const launcher = script("launcher", posixLauncher({ exec, shimPath, appImage: true }).replace("#!/bin/sh\n", ""));
    expect((await run([launcher])).stdout).toBe(`node=1|${shimPath}|--no-sandbox|`);
  });

  test("falls back to a system Node, else says how to repair it", async () => {
    const launcher = script("launcher", posixLauncher({ exec: join(dir, "gone"), shimPath: "/x/shim.js", appImage: false }).replace("#!/bin/sh\n", ""));
    mkdirSync(join(dir, "bin"));
    const empty = await run([launcher], { PATH: join(dir, "bin") });
    expect(empty.code).toBe(1);
    expect(empty.stdout).toBe("");
    expect(empty.stderr).toContain("Start OpenPCB once");
    script("bin/node", 'printf "node %s" "$1"');
    expect((await run([launcher], { PATH: join(dir, "bin") })).stdout).toBe("node /x/shim.js");
  });

  test("a client that starts the installed launcher reaches the app that installed it", async () => {
    const built = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/mcp-shim/index.ts")], target: "node", format: "cjs" });
    await Bun.write(join(dir, "bundled.js"), built.outputs[0]!);
    // Node, as in the packaged app: Bun would not mind a user's ES module package.
    const { server } = install({ execPath: Bun.which("node")! });
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    const requests: string[] = [];
    const app = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        requests.push(request.headers.get("authorization") ?? "none");
        return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
      },
    });
    writeFileSync(join(dir, "data", "mcp.json"), JSON.stringify({
      version: 1, url: `http://127.0.0.1:${app.port}/mcp`, port: app.port, token: "sibling-token", pid: process.pid, appVersion: "1.0.0",
    }));
    // A shell whose config folder is not the one the app uses.
    const elsewhere = { ...process.env, HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "config"), OPENPCB_MCP_PORTFILE: undefined };
    const child = Bun.spawn([server!.command], { env: elsewhere, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } })}\n`);
    await child.stdin.end();
    const output = await new Response(child.stdout).text();
    app.stop(true);
    expect(JSON.parse(output.split("\n")[0]!)).toMatchObject({ id: 1, result: { serverInfo: { name: "openpcb" } } });
    expect(requests[0]).toBe("Bearer sibling-token");
  }, 20_000);
});

describe("finding the portfile", () => {
  test("the folder the bridge is installed in comes first, and an explicit path still wins", () => {
    const env = { ...defaultDiscoveryEnv(), env: {}, platform: "linux" as const, homedir: "/home/u", scriptPath: "/data/app/mcp/shim.js" };
    expect(candidatePaths(env)[0]).toBe("/data/app/mcp.json");
    expect(candidatePaths(env)).toContain("/home/u/.config/OpenPCB/mcp.json");
    expect(candidatePaths({ ...env, scriptPath: "/home/u/.config/OpenPCB/mcp/shim.js" }).filter((path) => path === "/home/u/.config/OpenPCB/mcp.json")).toHaveLength(1);
    expect(candidatePaths({ ...env, env: { OPENPCB_MCP_PORTFILE: "/x.json" } })).toEqual(["/x.json"]);
  });
});

describe("setting a client up by hand", () => {
  test.if(posix)("the terminal command registers exactly the launcher", async () => {
    mkdirSync(join(dir, "bin"));
    script("bin/claude", 'printf "%s\\n" "$@"');
    const launcherPath = join(dir, "openpcb-mcp");
    const [terminal, , desktop] = mcpSnippets("linux", stdioServer("linux", { exec: "/x", shimPath: "/y", launcherPath }));
    const { stdout } = await run(["/bin/sh", "-c", terminal!.value], { PATH: `${join(dir, "bin")}${delimiter}/bin` });
    expect(stdout.trim().split("\n")).toEqual(["mcp", "add", "--scope", "user", "openpcb", "--", launcherPath]);
    expect(JSON.parse(desktop!.value)).toEqual({ mcpServers: { openpcb: { command: launcherPath, args: [] } } });
  });

  test.if(posix)("the commands for Codex register the launcher and add the skills", async () => {
    mkdirSync(join(dir, "bin"));
    script("bin/codex", 'printf "%s|" "$@"; echo');
    const launcherPath = join(dir, "openpcb-mcp");
    const skills = join(dir, "claude-plugin");
    const server = stdioServer("linux", { exec: "/x", shimPath: "/y", launcherPath });
    const codex = (skillsDir?: string) => mcpSnippets("linux", server, skillsDir).find((snippet) => snippet.id === "codex")!;
    const { stdout } = await run(["/bin/sh", "-c", codex(skills).value], { PATH: `${join(dir, "bin")}${delimiter}/bin` });
    expect(stdout.trim().split("\n")).toEqual([
      `mcp|add|openpcb|--|${launcherPath}|`,
      `plugin|marketplace|add|${skills}|`,
      "plugin|add|openpcb@openpcb-desktop|",
    ]);
    expect(codex().value.split("\n")).toHaveLength(1);
    expect(codex().hint).not.toContain("skills");
  });

  test("the PowerShell command quotes paths, and an option separates -e from what follows", () => {
    const server = stdioServer("win32", { exec: "C:\\Jo & Ann's\\OpenPCB.exe", shimPath: "C:\\Data\\shim.js", launcherPath: "" });
    const [terminal, codex, desktop] = mcpSnippets("win32", server);
    expect(terminal!.hint).toContain("PowerShell");
    expect(terminal!.value).toBe(
      "claude mcp add -e ELECTRON_RUN_AS_NODE=1 --scope user openpcb -- 'C:\\Jo & Ann''s\\OpenPCB.exe' C:\\Data\\shim.js",
    );
    expect(codex!.value).toBe(
      "codex mcp add openpcb --env ELECTRON_RUN_AS_NODE=1 -- 'C:\\Jo & Ann''s\\OpenPCB.exe' C:\\Data\\shim.js",
    );
    expect(JSON.parse(desktop!.value).mcpServers.openpcb).toEqual(server);
  });
});
