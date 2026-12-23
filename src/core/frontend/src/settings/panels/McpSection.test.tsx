// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ClaudeCodeConnection, ClaudeCodeSkills, ClaudeCodeStatus, McpSetupConfig, RendererClaudeCode } from "../../../../contracts/app/mcp-setup";
import type { AssistantSettings } from "../../../../../sdks/assistant";
import { McpSection } from "./McpSection";

let container: HTMLDivElement;
let root: Root;
let config: McpSetupConfig;
let connection: ClaudeCodeConnection;
let cliPath: string | null;
let skills: ClaudeCodeSkills;
let api: { [K in keyof RendererClaudeCode]: ReturnType<typeof vi.fn<RendererClaudeCode[K]>> };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  connection = "none";
  cliPath = "/usr/local/bin/claude";
  skills = "none";
  config = { canConnect: true, notice: null, url: "http://127.0.0.1:4000/mcp", token: "t",
    snippets: [{ id: "claude-code", label: "Claude Code", hint: "", value: "claude mcp add openpcb" }] };
  api = {
    status: vi.fn(async (): Promise<ClaudeCodeStatus> => ({ cliPath, cliVersion: cliPath && "2.1.357", connection,
      removalAdvice: connection === "foreign" ? "run: claude mcp remove openpcb --scope user" : null, skills })),
    connect: vi.fn(async () => { connection = "connected"; return { ok: true, message: "Connected.", details: "$ claude mcp add" }; }),
    disconnect: vi.fn(async () => ({ ok: false, message: "Could not remove it.", details: "" })),
    addSkills: vi.fn(async () => { skills = "installed"; return { ok: true, message: "Skills added.", details: "$ claude plugin install" }; }),
    removeSkills: vi.fn(async () => { skills = "none"; return { ok: true, message: "Skills removed.", details: "" }; }),
  };
  window.electronAPI = { getMcpConfig: async () => config, claudeCode: api } as unknown as typeof window.electronAPI;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete (window as { electronAPI?: unknown }).electronAPI;
});

const show = (mcpEnabled = true) => act(async () => {
  root.render(<McpSection settings={{ mcpEnabled, mcpAllowWrites: false } as AssistantSettings} onSave={() => {}} />);
});
const button = (text: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === text);
const click = (text: string) => act(async () => button(text)!.click());

describe("connecting Claude Code from Settings", () => {
  test("nothing runs the claude command while the server is off", async () => {
    await show(false);
    expect(api.status).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Claude Code 2.1.357");
  });

  test("connect, then see the new state and what was run", async () => {
    await show();
    expect(api.status).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Claude Code 2.1.357 is installed and not connected.");
    expect(button("Disconnect")).toBeUndefined();
    await click("Connect Claude Code");
    expect(container.textContent).toContain("Claude Code 2.1.357 is connected.");
    expect(container.querySelector("details pre")?.textContent).toBe("$ claude mcp add");
    expect(button("Connect Claude Code")).toBeUndefined();
    await click("Disconnect");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not remove it.");
    await click("Check again");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  test("the skills are added and removed on their own", async () => {
    await show();
    await click("Add skills");
    expect(container.textContent).toContain("Skills: installed.");
    expect(container.textContent).toContain("is installed and not connected.");
    expect(button("Add skills")).toBeUndefined();
    await click("Remove skills");
    expect(button("Add skills")).toBeDefined();
    expect(api.connect).not.toHaveBeenCalled();
  });

  test("skills this app cannot change have no button", async () => {
    for (const [state, says] of [["foreign", "claude plugin marketplace remove"], ["unknown", "did not say"]] as const) {
      skills = state;
      await show();
      await click("Check again");
      expect(container.textContent).toContain(says);
      expect(button("Add skills") ?? button("Remove skills")).toBeUndefined();
    }
    skills = "disabled";
    await click("Check again");
    expect(button("Remove skills")).toBeDefined();
  });

  test("a failed check is shown, and gone after one that works", async () => {
    api.status.mockRejectedValueOnce(new Error("no answer from the app"));
    await show();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("no answer from the app");
    await click("Check again");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(button("Connect Claude Code")).toBeDefined();
  });

  test("the commands for a setup by hand are complete", async () => {
    await show();
    const values = [...container.querySelectorAll("pre")].map((item) => item.textContent);
    expect(values).toEqual(["claude mcp add openpcb",
      'claude mcp add --transport http --scope user openpcb http://127.0.0.1:4000/mcp --header "Authorization: Bearer t"']);
    expect(container.textContent).toContain("claude mcp remove openpcb --scope user");
  });

  test("a browser says where to connect a client", async () => {
    delete (window as { electronAPI?: unknown }).electronAPI;
    await show();
    expect(container.textContent).toContain("from the OpenPCB desktop app");
    expect(button("Check again")).toBeUndefined();
  });

  test("a click cannot start a second command", async () => {
    let finish = () => {};
    api.connect.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ ok: true, message: "", details: "" }); }));
    await show();
    await click("Connect Claude Code");
    expect([...container.querySelectorAll("button")].filter((item) => /Connect|Check/.test(item.textContent!)).every((item) => item.disabled)).toBe(true);
    await act(async () => finish());
    expect(api.connect).toHaveBeenCalledTimes(1);
  });

  test("it offers no change where it could not make one", async () => {
    for (const [state, text] of [["foreign", "first run: claude mcp remove openpcb --scope user"], ["unknown", "did not say"]] as const) {
      connection = state;
      await show();
      await click("Check again");
      expect(container.textContent).toContain(text);
      expect(button("Connect Claude Code") ?? button("Update connection") ?? button("Disconnect")).toBeUndefined();
    }
    cliPath = null;
    await click("Check again");
    expect(container.textContent).toContain("was not found on this computer");
    expect(button("Connect Claude Code")).toBeUndefined();
  });

  test("a moved app can be updated; a portable one says why it cannot be connected", async () => {
    connection = "outdated";
    await show();
    expect(button("Update connection")).toBeDefined();
    expect(button("Disconnect")).toBeDefined();
    await act(async () => root.unmount());
    root = createRoot(container);
    connection = "none";
    config = { ...config, canConnect: false, notice: "The portable version cannot be started.", snippets: [] };
    await show();
    expect(container.textContent).toContain("The portable version cannot be started.");
    expect(button("Connect Claude Code")).toBeUndefined();
    expect(container.textContent).toContain("claude mcp add --transport http --scope user openpcb http://127.0.0.1:4000/mcp");
  });
});
