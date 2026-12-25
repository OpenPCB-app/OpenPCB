import { useEffect, useState } from "react";
import { Check, Copy, Plug } from "lucide-react";
import type { McpSetupConfig, McpSnippet } from "../../../../contracts/app/mcp-setup";
import type { AssistantSettings } from "../../../../../sdks/assistant";
import { ClaudeCodeConnection } from "./ClaudeCodeConnection";

/**
 * MCP server controls.
 *
 * Two independent switches, both default off: the server itself, and whether
 * write tools are advertised to it. They are separate because enabling the
 * server is about reachability (read your designs from Claude Code) while
 * enabling writes hands an external process a scripted path to mutate them.
 *
 * `settings-store.ts` also forces writes off whenever the server is off, so the
 * disabled state here matches what the backend will actually persist.
 */

interface Props {
  settings: AssistantSettings | null;
  onSave: (patch: Partial<AssistantSettings>) => void;
}

/** For clients that cannot start a program. The port and the token change on every launch. */
function httpSnippet({ url, token }: McpSetupConfig): McpSnippet[] {
  if (!url) return [];
  return [
    {
      id: "http",
      label: "HTTP",
      hint: "The address and the token change whenever OpenPCB starts. After a restart, run “claude mcp remove openpcb --scope user”, then copy this again.",
      value: `claude mcp add --transport http --scope user openpcb ${url} --header "Authorization: Bearer ${token}"`,
    },
  ];
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => setCopied(true));
      }}
      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-control border border-border px-2 py-1 text-[11px] text-text-secondary hover:bg-surface-hover"
    >
      {copied ? (
        <>
          <Check className="h-3 w-3" /> Copied
        </>
      ) : (
        <>
          <Copy className="h-3 w-3" /> Copy
        </>
      )}
    </button>
  );
}

export function McpSection({ settings, onSave }: Props) {
  const [config, setConfig] = useState<McpSetupConfig | null>(null);
  const enabled = settings?.mcpEnabled ?? false;
  const allowWrites = settings?.mcpAllowWrites ?? false;

  useEffect(() => {
    if (!enabled) return;
    const api = window.electronAPI?.getMcpConfig;
    if (!api) return;
    // Re-read whenever the server is switched on: the URL carries the backend's
    // ephemeral port, which is new on every app launch.
    void api()
      .then(setConfig)
      .catch(() => setConfig(null));
  }, [enabled]);

  const claudeCode = window.electronAPI?.claudeCode;
  const snippets = config ? [...config.snippets, ...httpSnippet(config)] : [];

  return (
    <section>
      <div className="mb-2.5 flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wide text-text-caps">
        <Plug className="h-3 w-3" /> MCP server
      </div>

      <p className="mb-2 text-xs text-text-tertiary">
        Lets Claude Code, Claude Desktop and Codex read and edit the design you
        have open. OpenPCB must be running.
      </p>

      <label className="flex items-center gap-2 text-xs text-text-secondary">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => onSave({ mcpEnabled: e.target.checked })}
          className="h-3.5 w-3.5"
        />
        Enable MCP server
      </label>

      <label
        className={`mt-2 flex items-center gap-2 text-xs ${
          enabled
            ? "text-text-secondary"
            : "text-text-disabled"
        }`}
      >
        <input
          type="checkbox"
          disabled={!enabled}
          checked={allowWrites}
          onChange={(e) => onSave({ mcpAllowWrites: e.target.checked })}
          className="h-3.5 w-3.5"
        />
        Allow writes from MCP clients
        <span className="rounded bg-amber-100 px-1.5 text-[9px] text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
          Caution
        </span>
      </label>

      {enabled && (
        <p className="mt-1.5 text-[11px] text-text-tertiary">
          {allowWrites
            ? "Clients can build circuits and lay out boards. Changes apply at once, tracks and vias can also be removed at once, and you can undo each step. Deleting anything else waits for your approval in the chat panel."
            : "Read-only. Connected clients can inspect designs, run ERC/DRC and read the BOM, but cannot change anything."}
        </p>
      )}

      {enabled && config?.notice && (
        <p className="mt-2 rounded-card border border-status-warning-border bg-status-warning-soft p-2 text-[11px] text-status-warning">
          {config.notice}
        </p>
      )}

      {enabled && config && claudeCode && (
        <ClaudeCodeConnection api={claudeCode} canConnect={config.canConnect} />
      )}

      {enabled && snippets.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer text-[11px] text-text-secondary">Set up by hand</summary>
          <div className="mt-2 flex flex-col gap-2">
            {snippets.map((snippet) => (
              <div key={snippet.id} className="rounded-card border border-border p-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium text-text-secondary">{snippet.label}</div>
                    <div className="text-[10px] text-text-tertiary">{snippet.hint}</div>
                  </div>
                  <CopyButton value={snippet.value} />
                </div>
                <pre className="mt-1.5 overflow-x-auto rounded bg-surface-panel p-1.5 text-[10px] text-text-secondary">
                  {snippet.value}
                </pre>
              </div>
            ))}
          </div>
        </details>
      )}

      {enabled && !window.electronAPI && (
        <p className="mt-2 text-[11px] text-text-tertiary">
          Clients are connected from the OpenPCB desktop app.
        </p>
      )}
    </section>
  );
}
