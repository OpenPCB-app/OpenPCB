import { app } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { McpSetupConfig } from "../../../src/core/contracts/app/mcp-setup.js";
import { isFeatureEnabled } from "../../../src/core/contracts/feature-flags/backend";
import { defaultCliEnv } from "./claude-code-cli.js";
import { createClaudeCodeSetup } from "./claude-code-setup.js";
import { installSkills } from "./claude-code-skills.js";
import { log as electronLog } from "./logger.js";
import { installMcpLauncher, type InstalledLauncher } from "./mcp-launcher.js";
import { launcherPlatform, locationNotice, mcpSnippets } from "./mcp-launcher-content.js";
import { ensureMcpToken } from "./mcp-portfile.js";

const log = electronLog.scope("mcp");

let dataDir: string | null = null;
let launcher: InstalledLauncher | null = null;
let skillsDir: string | null = null;

/** Runs on every launch, so that a client's config still works after the app has moved. */
export function prepareMcpSetup(appDataDir: string): void {
  if (!isFeatureEnabled("mcp.server")) return;
  dataDir = appDataDir;
  const bundledShim = app.isPackaged
    ? join(process.resourcesPath, "mcp", "shim.js")
    : join(app.getAppPath(), "dist", "mcp", "shim.js");
  try {
    launcher = installMcpLauncher({
      dir: join(appDataDir, "mcp"),
      bundledShim,
      platform: process.platform,
      execPath: process.execPath,
      env: process.env,
    });
    log.info(`MCP clients start: ${launcher.server?.command ?? "nothing"} (${launcher.location})`);
  } catch (error) {
    // Not fatal: only the connection of MCP clients depends on it.
    log.warn(`Failed to install the MCP launcher (bridge present: ${existsSync(bundledShim)}): ${String(error)}`);
  }
  const bundledSkills = app.isPackaged
    ? join(process.resourcesPath, "claude-plugin")
    : join(app.getAppPath(), "resources", "claude-plugin");
  // Known even when the update fails: an older copy there still works and can be removed.
  skillsDir = join(appDataDir, "mcp", "claude-plugin");
  try {
    installSkills(bundledSkills, skillsDir);
  } catch (error) {
    log.warn(`Failed to install the Claude Code skills: ${String(error)}`);
  }
}

export function mcpSetupConfig(backendUrl: string | null): McpSetupConfig {
  const server = launcher?.server ?? null;
  return {
    snippets: server ? mcpSnippets(launcherPlatform(process.platform), server, skillsDir) : [],
    canConnect: server !== null,
    notice: launcher
      ? locationNotice(launcher.location)
      : "OpenPCB could not install its MCP launcher. Restart OpenPCB; if this stays, see the logs in Settings → General.",
    url: backendUrl && `${backendUrl}/api/modules/assistant/mcp`,
    token: ensureMcpToken(),
  };
}

export const claudeCodeSetup = createClaudeCodeSetup({
  cli: defaultCliEnv(),
  server: () => launcher?.server ?? null,
  recordFile: () => join(dataDir ?? app.getPath("userData"), "mcp", "claude-code.json"),
  skillsDir: () => skillsDir,
});
