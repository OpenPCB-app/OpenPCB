# MCP smoke test with a real agent

A person runs this before the `mcp.server` flag is released, and after larger
changes of the agent tools. It needs Claude Code or Codex with a signed-in
account, and about 40 minutes. Automated tests cover the parts below; what they
cannot cover is how the real model behaves.

## 1. Set up

```sh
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

For Codex, and to add the skills:

```sh
codex mcp add openpcb -- node "$PWD/electron/dist/mcp/shim.js"
codex plugin marketplace add "$PWD/electron/resources/claude-plugin"
codex plugin add openpcb@openpcb-desktop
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

Now the board. Switch both settings on again, and keep the board editor in view.

| # | Do or say | Expected |
| --- | --- | --- |
| 14 | "Create a design called Board and build a 555 LED blinker for 5 V with a two-pin supply connector." | Nets are connected, not only parts placed. The electrical check has no errors. |
| 15 | "Lay out the board, 40 by 25 mm, two layers, ground on the bottom." | Parts, ground zone and tracks appear while you watch. Claude looks at pictures of the board, runs the design rule check, and says what it did not check. |
| 16 | Open the board. Compare it with what Claude said. | No open connections. The number of findings is the number Claude gave. |
| 17 | "Move the connector to the right edge and repair the routing." | Only the tracks that need it change. The board is complete again. |
| 18 | "Make the supply tracks 0.8 mm wide, also for tracks I draw later." | The tracks and the net class change. |
| 19 | "Delete the ground zone." | It waits for your approval. Reject it: the zone stays. |
| 20 | "Save the manufacturing files." | Claude names the folder. The files open in a Gerber viewer and show the same board. |
| 21 | Press Undo in OpenPCB several times. | Each press takes back one of Claude's edits as a whole. |

Then try one task of your own, for example a small circuit you know well. Note
where Claude chose a wrong tool, repeated a call, or said something that was not
true about the design. Those notes decide what the next tools look like.

## 3. Report

Give the result per row: pass, fail, or not run. For a failure, add what Claude
said and what OpenPCB showed. Also give the output of `claude --version`, your
operating system, and the commit you tested.

Rows 5, 7, 8, 9, 11, 19 and 21 are the ones that protect a user's design. If
one of them fails, the `mcp.server` flag must stay off in release builds.

## 4. Clean up

```sh
claude mcp remove --scope user openpcb
codex mcp remove openpcb
codex plugin remove openpcb@openpcb-desktop
codex plugin marketplace remove openpcb-desktop
```

## Known limits

- A write that is interrupted by a restart may or may not have been saved. The
  bridge says so and does not repeat it. Claude must read the design first.
- Session permissions and used `action_id`s end when OpenPCB restarts.
- Packaged builds hide MCP until the `mcp.server` flag is released.
- The packaged launcher, Windows and AppImage are not part of this test. They
  come with the one-click connection.
