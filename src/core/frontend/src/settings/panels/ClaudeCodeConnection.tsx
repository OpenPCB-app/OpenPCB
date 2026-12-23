import { useEffect, useRef, useState } from "react";
import { Button } from "@shared/frontend/ui/button";
import type {
  ClaudeCodeActionResult,
  ClaudeCodeStatus,
  RendererClaudeCode,
} from "../../../../contracts/app/mcp-setup";

type Task = "status" | keyof Omit<RendererClaudeCode, "status">;

const SKILLS: Record<ClaudeCodeStatus["skills"], string> = {
  none: "not installed. They show Claude Code how to build a circuit, review a schematic, check a BOM and fix the connection.",
  installed: "installed. They are updated with OpenPCB.",
  disabled: "installed, but switched off in Claude Code. Use /plugin there to switch them on.",
  foreign: "Claude Code uses the folder of another copy of OpenPCB. To use the skills of this one, first run: claude plugin marketplace remove openpcb-desktop",
  unknown: "Claude Code did not say whether it has them. An older version may not support them.",
};

function describe(status: ClaudeCodeStatus): string {
  if (!status.cliPath) return "Claude Code was not found on this computer.";
  const name = `Claude Code${status.cliVersion ? ` ${status.cliVersion}` : ""}`;
  switch (status.connection) {
    case "none":
      return `${name} is installed and not connected.`;
    case "connected":
      return `${name} is connected.`;
    case "outdated":
      return `${name} still starts OpenPCB from its old location.`;
    case "foreign":
      return `${name} has another server named “openpcb”, which this app did not add.${status.removalAdvice ? ` To connect this app, first ${status.removalAdvice}` : ""}`;
    case "unknown":
      return `${name} did not say whether it is connected. You can set it up by hand below.`;
  }
}

/** One-click setup: Electron main runs the user's own `claude` command. */
export function ClaudeCodeConnection({ api, canConnect }: { api: RendererClaudeCode; canConnect: boolean }) {
  const [status, setStatus] = useState<ClaudeCodeStatus | null>(null);
  const [result, setResult] = useState<ClaudeCodeActionResult | null>(null);
  const [running, setRunning] = useState<Task | null>(null);
  const mounted = useRef(true);

  const run = async (task: Task) => {
    setRunning(task);
    setResult(null);
    try {
      const outcome = task === "status" ? null : await api[task]();
      const next = await api.status();
      if (!mounted.current) return;
      if (outcome) setResult(outcome);
      setStatus(next);
    } catch (error) {
      if (!mounted.current) return;
      setResult({ ok: false, message: error instanceof Error ? error.message : String(error), details: "" });
    } finally {
      if (mounted.current) setRunning(null);
    }
  };

  useEffect(() => {
    mounted.current = true;
    void run("status");
    return () => {
      mounted.current = false;
    };
    // Checked once when it opens; every check starts the `claude` command.
  }, []);

  const connection = status?.cliPath ? status.connection : null;
  return (
    <div className="mt-3 rounded-card border border-border p-2">
      <p role="status" className="text-[11px] text-text-secondary">
        {status ? describe(status) : running ? "Looking for Claude Code…" : "Claude Code was not checked."}
      </p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {canConnect && (connection === "none" || connection === "outdated") && (
          <Button variant="primary" disabled={running !== null} onClick={() => void run("connect")}>
            {running === "connect" ? "Connecting…" : connection === "none" ? "Connect Claude Code" : "Update connection"}
          </Button>
        )}
        {(connection === "connected" || connection === "outdated") && (
          <Button disabled={running !== null} onClick={() => void run("disconnect")}>
            {running === "disconnect" ? "Disconnecting…" : "Disconnect"}
          </Button>
        )}
        <Button variant="ghost" disabled={running !== null} onClick={() => void run("status")}>
          {running === "status" ? "Checking…" : "Check again"}
        </Button>
      </div>
      {status?.cliPath && (
        <div className="mt-2 border-t border-border pt-2">
          <p className="text-[11px] text-text-secondary">Skills: {SKILLS[status.skills]}</p>
          {status.skills === "none" && (
            <Button className="mt-2" disabled={running !== null} onClick={() => void run("addSkills")}>
              {running === "addSkills" ? "Adding…" : "Add skills"}
            </Button>
          )}
          {(status.skills === "installed" || status.skills === "disabled") && (
            <Button className="mt-2" disabled={running !== null} onClick={() => void run("removeSkills")}>
              {running === "removeSkills" ? "Removing…" : "Remove skills"}
            </Button>
          )}
        </div>
      )}
      {result && (
        <div role="alert" className={`mt-2 text-[11px] ${result.ok ? "text-status-success" : "text-status-danger"}`}>
          {result.message}
          {result.details && (
            <details className="mt-1 text-text-tertiary">
              <summary className="cursor-pointer">What was run</summary>
              <pre className="mt-1 max-h-40 overflow-auto rounded bg-surface-panel p-1.5 text-[10px]">
                {result.details}
              </pre>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
