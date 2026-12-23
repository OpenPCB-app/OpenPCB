import type { McpSetupConfig, RendererClaudeCode } from "../../../src/core/contracts/app/mcp-setup.js";
import {
  requireTrustedCredentialSender,
  type CredentialIpcRegistrar,
  type CredentialTrust,
} from "./credential-ipc.js";

/**
 * The config carries the MCP bearer token, and the other calls run a program
 * and change the user's Claude Code settings. Only the app's own page may ask,
 * and it cannot say what to run.
 */
export function registerMcpSetupIpc(
  ipc: CredentialIpcRegistrar,
  trust: CredentialTrust,
  getConfig: () => McpSetupConfig,
  claudeCode: RendererClaudeCode,
): void {
  const calls = {
    "mcp:config": getConfig,
    "mcp:claude-code:status": claudeCode.status,
    "mcp:claude-code:connect": claudeCode.connect,
    "mcp:claude-code:disconnect": claudeCode.disconnect,
    "mcp:claude-code:add-skills": claudeCode.addSkills,
    "mcp:claude-code:remove-skills": claudeCode.removeSkills,
  };
  for (const [channel, call] of Object.entries(calls)) {
    ipc.handle(channel, (event) => {
      requireTrustedCredentialSender(event, trust);
      return call();
    });
  }
}
