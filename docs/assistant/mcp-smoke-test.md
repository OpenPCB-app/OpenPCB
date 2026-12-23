# MCP smoke test with real Claude Code

A person runs this once before OpenPCB gets agent tools for the PCB. It needs
Claude Code with a signed-in account, and about 20 minutes. Automated tests
cover the parts below; what they cannot cover is how the real model behaves.

Use the branch that holds all MCP slices together: `claude/mcp-smoke-test`.
It is for this test only and is not meant to be merged.

## 1. Set up

```sh
git fetch origin claude/mcp-smoke-test
git switch claude/mcp-smoke-test
npm ci
npm run dev:electron
```

In OpenPCB, open **Settings → Assistant → MCP**. Switch on **Enable MCP server**
and **Allow writes from MCP clients**.

In a second terminal, in the repository:

```sh
bun scripts/mcp-smoke-preflight.ts --write
claude mcp add --scope user openpcb -- node "$PWD/electron/dist/mcp/shim.js"
```

The preflight does what Claude Code does, without a model. If it fails, fix that
first: the message says how. It leaves one card waiting in the design
"MCP preflight …". Reject it, then delete that design.

A development build keeps its own database, so your normal designs are not used.

## 2. Run

Keep OpenPCB and Claude Code visible side by side. Start `claude` in an empty
folder. Say the text in the second column, and tick a row only if everything in
the third column happens.

| # | Do or say | Expected |
| --- | --- | --- |
| 1 | `/mcp` | `openpcb` is connected. |
| 2 | "List my OpenPCB designs." | The same designs as on the Home screen. |
| 3 | "Create a design called Smoke and place two resistors and one capacitor." | No approval is asked. Claude's summary matches the design. |
| 4 | Open **Smoke**. Say "Add an LED." | The LED appears within about a second, without a reload. Your zoom and selection stay. |
| 5 | Start dragging a part and hold it. Say "Add one more resistor." Release when Claude is done. | Your drag is not interrupted. The new resistor appears after you release. |
| 6 | Press Undo in OpenPCB. | Claude's last edit is undone. Ask "What parts are in Smoke?": the answer matches the canvas. |
| 7 | Close the Assistant panel. Say "Delete the capacitor." | The capacitor stays. The Assistant button shows a count. The panel shows a card from Claude Code that names the capacitor. |
| 8 | Click **Apply**. | The capacitor disappears from the canvas. |
| 9 | "Delete the LED." Click **Reject**. Then say "Continue." | The LED stays. Claude says that you rejected it and does not send the same deletion again. |
| 10 | Quit OpenPCB. Ask "What parts are in Smoke?" | Claude says that OpenPCB is not running. It does not invent an answer. |
| 11 | Start OpenPCB again, without restarting Claude Code. Ask again. | It works again. Claude chooses the design again if it has to. |
| 12 | Switch off **Allow writes from MCP clients**. Say "Add a resistor." | Nothing changes in the design. Claude says that it cannot write. |
| 13 | Switch off **Enable MCP server**. Ask for the list of designs. | Claude says that the server is off, and how to switch it on. |

Then try one task of your own, for example a small circuit you know well. Note
where Claude chose a wrong tool, repeated a call, or said something that was not
true about the design. Those notes decide what the next tools look like.

## 3. Report

Give the result per row: pass, fail, or not run. For a failure, add what Claude
said and what OpenPCB showed. Also give the output of `claude --version`, your
operating system, and the commit you tested.

Rows 5, 7, 8, 9 and 11 are the ones that protect a user's design. If one of
them fails, the PCB tools must wait.

## 4. Clean up

```sh
claude mcp remove --scope user openpcb
```

## Known limits

- A write that is interrupted by a restart may or may not have been saved. The
  bridge says so and does not repeat it. Claude must read the design first.
- Session permissions and used `action_id`s end when OpenPCB restarts.
- Packaged builds hide MCP until the `mcp.server` flag is released.
- The packaged launcher, Windows and AppImage are not part of this test. They
  come with the one-click connection.
