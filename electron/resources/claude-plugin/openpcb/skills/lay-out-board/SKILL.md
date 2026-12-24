---
name: lay-out-board
description: Place, route and finish a PCB layout in OpenPCB, up to a checked board. Use when the user asks to lay out, place, route, autoroute, change or clean up a board in OpenPCB.
---

# Lay out a board in OpenPCB

If only tools that read are listed, the user has to switch on **Allow writes from MCP clients** in OpenPCB
(Settings → Assistant). Say so and stop.

A board is done when it is fully connected, passes the design rule check **and** would work as a circuit. The check knows
nothing about the last part: a decoupling capacitor on the wrong side of the board passes it. That part is your job.

## Ask first, or decide yourself

**Ask**, in one message, what makes a board useless when it is wrong: size and shape, positions of connectors, holes and
anything a case has to fit, the current of each supply, mains or other dangerous voltages, the manufacturer, and impedance.
**Decide and report** the rest, such as layer count, where parts go inside the outline, and zones.

## Steps

1. **Start clean.** Pin the design with `designer_use_design`. Read `designer_get_pcb_state` and `designer_run_erc`. Fix the
   schematic first; a part without a footprint cannot be placed (`designer_set_footprint`).
2. **Board and rules.** `pcb_set_board` for outline and layers, `pcb_set_rules` for clearances and net classes. Take the limits
   from the manufacturer. Two layers do for simple boards; take four, with a ground plane inside, for fast signals, dense
   parts or a switching regulator. Work out the numbers with `pcb_calculate`, do not estimate them: track width and number
   of vias for a current, spacing for a voltage, width and gap for an impedance. Read what it says under `assumed`. An
   impedance needs the real layer stack of the manufacturer; without it, say that it is open. Put the results into net
   classes.
3. **Place**, with `pcb_place`, many parts per call:
   1. what the case fixes: connectors, holes (`pcb_edit_features`, with `head_mm` where a screw head needs room), switches, displays;
   2. the main ICs, turned so that their connections point at each other and cross little;
   3. what belongs to one pin, right beside that pin and on the same side: decoupling capacitors, crystals and their load
      capacitors, feedback dividers, the input capacitor and inductor of a switching regulator;
   4. the rest, next to the part it serves.

   Use `dry_run` to compare arrangements. Then look at the board with `pcb_render`: long or crossing airwires mean that the
   placement is not ready. Moving a part now costs one call; after routing it costs the routing. `pcb_move_group` shifts or
   turns a finished block or the whole layout, with the copper inside it.
4. **Ground and supply.** Add zones with `pcb_edit_areas` before the signals. Keep the ground zone in one piece.
5. **Route the critical nets first.** USB and other differential pairs come before everything else, with `pcb_route_pair`,
   never as two single nets. Keep a pair on the outer layers when its lengths matter. Then a few nets at a time with
   `pcb_route` and `nets`: supplies, switching nodes and crystals, then analog. Use `pcb_edit_copper` where the exact path
   matters.
6. **Route the rest** with one `pcb_route` call without `nets`.
7. **Work on what failed.** Each connection in `failed` has a reason, what blocks it and where. Look at the place with
   `pcb_render` and `area`. Then change the cause: move the part, allow another layer, or name the blocking nets in
   `may_remove`. The same call again gives the same result. Many rounds are normal. A new class width does not change
   tracks that exist: name the net in both `nets` and `may_remove` to lay it anew.
8. **Finish the copper.** Bring nets of a length group and the two sides of a pair to length with `pcb_tune_length`; this
   comes last, because every later change breaks it. Join ground zones on several layers with `pcb_stitch`.
9. **Review.** Do this every time, also when every call reported success:
   - `designer_run_drc`: no errors, nothing unconnected. Read the warnings too.
   - `pcb_review_layout`: go through each finding.
   - `pcb_calculate` with `net_drop` for each supply that carries real current: the voltage lost in the copper as it is routed.
   - `pcb_render` for `top` and `bottom`: names readable and beside their part, nothing over the edge, pin 1 marks visible.
     `names` in `pcb_place` finds a free place for the names; `name` in a move puts one where you want it.

   Fix what you find, then do the review again.
10. **Report** what the last results confirmed, each accepted warning with its reason, your own choices, and what nobody has
    checked: heat, whether the parts fit the case, and currents or impedance that you did not calculate. Do not call the board
    ready to order. When the user wants the files, `designer_save_manufacturing_files` writes them and says where.

## Rules

- **Never make a finding disappear by changing the check.** Do not lower a rule below what the manufacturer allows, waive a
  finding, or alter a footprint to pass. If a rule is really wrong for this board, ask the user.
- Do not measure in a picture. Positions come from `designer_get_pcb_state`, clearances from `designer_run_drc`.
- Every edit is one undo step and tells you which connections and findings changed. New findings are yours: deal with them
  before you go on. `designer_undo` takes back your own last step.
- Tracks and vias can be removed at once. Deleting zones, holes, texts or parts waits for the user; call
  `assistant_await_proposal`, and do not edit the design in the meantime.
- If a call was interrupted, read the board before you repeat it.
