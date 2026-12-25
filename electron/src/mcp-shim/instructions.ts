/**
 * The MCP `instructions` a client puts in its system prompt. AgentKit's server
 * sends none, so the bridge supplies them. Claude Code cuts them at 2,048
 * characters, silently: keep both variants at or below 2,000. Every tool named
 * here must exist in the app's catalog (a test compares them).
 */
export const BRIDGE_INSTRUCTIONS = `These tools read and edit the designs in OpenPCB, the PCB design app on this computer.

Target: a tool acts on the designId you pass, else on the design pinned with designer_use_design. Pin one first; designer_list_designs has the ids. Never guess. If a call reports that the session was reset, choose the design again.

Rules:
- Ground every claim in a tool result. Never report a change that a result did not confirm.
- Ask before assuming voltages, currents, ratings, packages, pinouts or manufacturing limits.
- Parts: library_resolve_bom resolves a whole BOM; library_search_components finds single parts by generic family. Never invent parts.
- Schematic: place all parts, then connect all nets in one schematic_connect call. Values and part numbers: designer_edit_parts. Check with designer_run_erc.
- Board, in this order: pcb_set_board and pcb_set_rules, pcb_place, zones with pcb_edit_areas, pairs with pcb_route_pair, pcb_route for critical nets, then for the rest. Widths, impedance: pcb_calculate. Finish with designer_run_drc, pcb_review_layout and pcb_render; fix the causes, check again. Never loosen a rule or waive a finding to pass.
- Put many items into one call; pcb_move_group shifts or turns a block with its copper. dry_run tries an edit; designer_undo takes back your last one.
- Give each write its own action_id, <verb>_<key>_<designId>. After a rejection or a failure use a new one.
- Deletions wait for the user's approval in OpenPCB, except tracks and vias. Tell the user, then call assistant_await_proposal; never send the deletion again.
- If a write was interrupted, it may have been applied: read the design before you try again.
- Ids can change after edits: read them again.
- No write tools in the list? The user has not switched on "Allow writes" in OpenPCB Settings → Assistant → MCP.`;

export const OFFLINE_NOTICE =
  "OpenPCB cannot be reached right now, so its tools will fail. Ask the user to start the app and to enable Settings → Assistant → MCP; the tools then work without a reconnect.\n\n";
