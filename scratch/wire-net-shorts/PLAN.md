# Claude Code over MCP: stop wiring from joining nets, then your smoke test

## Context

The previous plan is done: slices 0–9 and the smoke-test kit are published as draft PRs 14–24. While checking the last one, I confirmed a serious bug that is already on `master`: **OpenPCB can join two nets when it draws or rearranges wires. The result says "ok" and ERC reports nothing.**

- **How often:** a header, resistor and LED wired pin to pin through MCP came out wrong in 6 of 10 builds; a 555 circuit in 6 of 6. On clean `master`, placing the wires alone shorted 2 of 3 layouts every time, and rearranging shorted the third in 8 of 12 runs.
- **Who is affected:** Claude Code and every other path that lets OpenPCB choose the wire's route, so the in-app assistant too.
- **So far:** the build skill in PR 24 avoids it (wide spacing, named nets, a check of every net). That only helps people who install the skill.

**Status (23 Dec, 19:10 UTC):** you have approved this plan twice. Each time, a restart put the session back in plan mode, so it needs your approval again. The scope is unchanged. Step 1 is done. The local branch for the fix exists, with no changes in it yet.

**Outcome:** a wire OpenPCB routes itself connects only what it was asked to connect, or is refused. Then you test all slices at once, with this fix in.

## The cause

1. `collectWireObstacles` (`src/shared/schematic-routing/wire-obstacles.ts`) leaves out both parts a wire connects, so the wire can leave the pin. Their *other* pins are then no obstacle, and a wire that crosses a pin connects to it (`deriveNetComponents` in `projection-world.ts`).
2. If no clean route exists, `routeSchematicWireDetailed` returns a plain L-shape that may cross anything. It is only marked `colliding`.
3. The merge guard (`net-merge-guard.ts`) does not cover `create_wire`. For rearranging, it refuses only when two *named* nets merge.

## Step 1: Finish PR 24 (done)

The [comment on its failing CI](https://github.com/OpenPCB-app/OpenPCB/pull/24#issuecomment-8005049409) is posted, and OPENPCB-207 links to the PR. No PR has review comments.

## Step 2: Fix the bug (one small PR from `master`, branch `claude/fix-wire-net-shorts`)

| Part | Change |
|---|---|
| **Router** | Every pin and supply symbol other than the wire's own two ends becomes an obstacle, those on the connected parts included. The margin is small enough to leave pins 2.54 mm apart. If no clean route exists, try again with only these pins as obstacles; bodies and wires may then be crossed (ugly, but correct). `SchematicRouteResult` reports when even that fails |
| **New wire without a given path** (`command-executor.ts`) | Refuse it when no pin-safe route exists, using the existing "wire path is invalid" error. Wires the user draws by hand stay as they are |
| **Rearranging** (`arrange-schematic.ts`, `store.ts`, `net-merge-guard.ts`) | Compare which pins are connected before and after. On any difference, joined *or* split, refuse and roll back, so the sheet stays as it was. This reuses the guard's existing rollback |
| **Assistant and MCP** | If the rearranging after an edit is refused, the new wires stay and the result says that the sheet was not rearranged. That is not a failed edit. Today any refused step makes the whole result "partial" (`native-applier.ts`, `applySchematicProposalOperations`), so both need this one exception |

Moving a part uses the same router and becomes safer too. It never gets refused for a missing route, so dragging keeps working.

**One thing to check while I am there:** rearranging moves parts but not net labels, so a label may lose its pin. If so, the new comparison refuses it. Moving labels along with their pin would be a separate change.

**Not included:** repairing schematics that already have joined nets. The app cannot know what was intended, so the PR text will tell users to check their nets.

**Tests** (Bun, in `src/core/backend/tests/`):
- LED and 555 circuits pin to pin, plus random small circuits with a fixed seed. After every wire and after rearranging, the connected pins must be exactly the intended ones.
- A route that would have to cross a pin is refused, and nothing changes.
- Existing router, merge-guard and rearrange tests stay green. Undoing each part of the fix must fail a test.
- An independent reviewer then tries to break it, because this changes how every automatic wire is drawn.

I also create a Plane item for the bug.

## Step 3: Put everything on the smoke-test branch

- Merge slices 7–9 and the fix into `claude/mcp-smoke-test`, and regenerate the tool catalog.
- Add three checks to `docs/assistant/mcp-smoke-test.md`: Connect from Settings, add the skills, and build a small LED circuit and compare its nets.
- Run the full suites and the preflight script there. Compare any failure with clean `master`.

**Then I hand over to you.** If you have already started testing, your results stay useful: this only adds commits.

## Later (unchanged)

- **Wave C (OPENPCB-208)**, after your smoke test: PCB tools and undo of a session's own edits. I plan it in detail once I know your results.
- **Merge order:** the fix can go in at any time. Then 14 → 16 → 17 → 18 → 19 → 15 → 20, 21 after 15, then 22 → 23 → 24. I update 18 once 17 is merged.
- **Small follow-up:** the text of `designer_propose_schematic_edits` says to leave out coordinates that power ports and labels require.

## Risks

- **Automatic wires will look different**, with more detours around pins. Tests that compare exact routes may need new expected values; I will list each one in the PR.
- **Dense sheets:** more obstacles can make the router reach its size limit sooner. The second attempt covers that, and I will measure the time on a large sheet.
- **PRs 8, 9 and 12** also edit `store.ts`, and 12 also `command-executor.ts`. I keep the edits there small.
- **Still untested:** Claude Code with a real model on these slices, a packaged build, macOS and Windows.

## Verification

- Repeat today's measurements on the fixed code: every circuit that shorted must be right in all runs, including pin to pin and without part positions.
- Backend suite in shards, module backend, Vitest, all typechecks including `electron/`, and generated contracts.
- One look in the real editor at an LED and a 555 circuit after rearranging, to confirm that the drawing is readable.
- **Final proof:** your smoke test.

## What approving this authorises

- A new branch, one **draft PR** and one Plane item for the net bug.
- Pushing slices 7–9 and the fix to `claude/mcp-smoke-test`, still without a PR.
- Pushing fixes to my own branches, watching their CI, and leaving one explaining comment on a PR of mine when its CI fails for reasons outside it.

I will **not** merge anything, switch on `mcp.server`, touch trusted keys, or change PRs 8–13.
