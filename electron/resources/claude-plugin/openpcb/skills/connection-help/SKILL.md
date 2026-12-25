---
name: connection-help
description: Fix the connection between this agent and the OpenPCB desktop app. Use when OpenPCB tools are missing, fail, or say that OpenPCB is not running, disabled or was reset.
---

# Fix the connection to OpenPCB

Claude Code or Codex starts a small bridge, the MCP server `openpcb`. It passes calls on to the OpenPCB app on the same computer. The
bridge stays connected while the app is closed, and finds the app again when it starts.

| What you see | What to do |
|---|---|
| No `openpcb` server or tools at all | The user opens OpenPCB → Settings → Assistant, switches on **Enable MCP server**, and clicks **Connect Claude Code**; for Codex, they run the commands under **Set up by hand**. Then they start a new session. |
| "OpenPCB is not running" | The user starts OpenPCB. Try again; no reconnect is needed. |
| "MCP server is disabled" | The user switches on **Enable MCP server** in Settings → Assistant. |
| Only tools that read | The user switches on **Allow writes from MCP clients** in the same place. |
| "session was reset" | Choose the design again with `designer_use_design`. |
| "broke during this call" or "did not answer in time" | The change may have been applied. Read the design before you repeat it. |
| "too many MCP sessions" | The user closes agent sessions they no longer need. |
| "refused the access token" | The user restarts OpenPCB. |
| "does not offer MCP" or "Update OpenPCB" | The user updates OpenPCB. |
| The server fails to start, or stopped after an update | The user starts OpenPCB once, then runs `/mcp` in Claude Code to reconnect, or starts a new Codex session. If Settings → Assistant shows **Update connection**, they click it. |
| An edit stays pending | The user approves or rejects it under "Waiting for your approval" in OpenPCB. |

A session sees only its own edits with `assistant_list_pending_proposals`. After OpenPCB or the agent restarted, older ones no
longer show there; the user still finds them in OpenPCB.

To check that it works, call `designer_list_designs`.
