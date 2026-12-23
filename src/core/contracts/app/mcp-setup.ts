/** What Settings needs to connect an MCP client, as Electron main reports it. */

export interface McpSnippet {
  id: string;
  label: string;
  hint: string;
  value: string;
}

export interface McpSetupConfig {
  /** Commands and config for setting a client up by hand. */
  snippets: McpSnippet[];
  /** Whether this copy of the app has a stable path that a client can start. */
  canConnect: boolean;
  /** Something the user should know or do first, or null. */
  notice: string | null;
  /** Streamable HTTP endpoint; null until the backend is listening. */
  url: string | null;
  token: string;
}

/**
 * The `openpcb` server as Claude Code has it.
 *
 * - `outdated`: this app added it, but the app has moved since.
 * - `foreign`: someone else added it, so the app never changes it.
 * - `unknown`: the `claude` command did not give a usable answer.
 */
export type ClaudeCodeConnection = "none" | "connected" | "outdated" | "foreign" | "unknown";

/**
 * This app's skills in Claude Code.
 *
 * - `disabled`: installed, but the user switched them off in Claude Code.
 * - `foreign`: Claude Code takes them from the folder of another copy of OpenPCB.
 * - `unknown`: the `claude` command cannot tell, for example because it is too old.
 */
export type ClaudeCodeSkills = "none" | "installed" | "disabled" | "foreign" | "unknown";

export interface ClaudeCodeStatus {
  cliPath: string | null;
  cliVersion: string | null;
  connection: ClaudeCodeConnection;
  /** For `foreign`: how the user can remove that entry, to follow "first". */
  removalAdvice: string | null;
  skills: ClaudeCodeSkills;
}

export interface ClaudeCodeActionResult {
  ok: boolean;
  message: string;
  /** Every command that ran and what it printed; empty when none ran. */
  details: string;
}

export interface RendererClaudeCode {
  status(): Promise<ClaudeCodeStatus>;
  connect(): Promise<ClaudeCodeActionResult>;
  disconnect(): Promise<ClaudeCodeActionResult>;
  addSkills(): Promise<ClaudeCodeActionResult>;
  removeSkills(): Promise<ClaudeCodeActionResult>;
}
