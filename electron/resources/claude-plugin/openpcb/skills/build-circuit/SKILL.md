---
name: build-circuit
description: Build or extend a circuit in the OpenPCB schematic from a description. Use when the user asks to design, create, place or wire a circuit in OpenPCB.
---

# Build a circuit in OpenPCB

If no OpenPCB tools are listed at all, use the `connection-help` skill. If only the tools that change a design are missing,
the user has to switch on **Allow writes from MCP clients** in OpenPCB (Settings → Assistant). Say so and stop.

## Ask first, or decide yourself

**Ask** when the request leaves something open that can destroy a part or make the board useless: supply and logic
voltages, currents, voltage and power ratings, a package the assembly depends on, connector pinouts, isolation and
safety. Put all questions in one message.

**Decide and report** what is easy to change: net label names, the order of reference designators, a common value for a
part whose job is clear. Say what you chose and why.

## Steps

1. **Design.** Call `designer_list_designs` and take the one the user means, or make a new one with `designer_create_design`.
   Then pin it with `designer_use_design`, a new one too. Never guess an id.
2. **Existing content.** In a design that is not empty, read `designer_get_schematic_connectivity` first and build on it.
3. **Parts.** Call `library_resolve_bom` once for the whole circuit. Ask for a generic family and give colour, value and
   package as requirements. `resolved` is not proof: compare the name and reasons of each selected part with what you asked
   for, and read its `assumptions`. For a `missing` part look once more with `library_search_components` and a broader term.
   If it is still missing, add it with `library_create_component`, but only from its datasheet, which the user gave you or
   which you read yourself: pin numbers, names and types, and the recommended land pattern. Look for a footprint with
   `library_search_footprints` first; call with `dry_run` and compare the picture with the datasheet. Correct a mistake with
   `library_edit_component`. Without the datasheet, tell the user what is missing; never fill in a pinout from memory.
   Never put in another part without saying so.
4. **Place.** Use `designer_propose_schematic_edits` for the parts only, with at most 20 parts per call, and give resistors,
   capacitors and the like their `value`. Leave out positions, power symbols and labels: OpenPCB finds room for the parts, and
   step 5 makes the rest. The result names the reference of each part.
5. **Connect.** Give `schematic_connect` all nets of the circuit in one call, with every pin that belongs to each:

   ```json
   { "nets": [
     { "net": "+5V", "pins": ["J1.1", "R1.1"] },
     { "net": "LED_A", "pins": ["R1.2", "D1.2"] },
     { "net": "GND", "pins": ["J1.2", "D1.1"] }
   ] }
   ```

   Take pin numbers and names from `designer_get_schematic_connectivity`, never from memory. Give a signal without a name one of
   your own. The first connections lay out the whole sheet; later ones leave the finished parts where they are.
6. **Check.**
   - Compare the pins of **every** net in the result with what you intended. For all nets of the design, read
     `designer_get_pcb_state` with `include: ["nets"]`. ERC does not know what you intended.
   - Call `designer_run_erc` and fix what it reports. For a pin left open on purpose, and for the connector or battery pin that
     brings in a supply, set the mark with `designer_set_pin_intent`. A mark hides the finding: use it only where the circuit
     says so, never to get rid of a missing wire.
   - Look at the sheet with `schematic_render`. Put parts that belong together side by side with `schematic_arrange`.
7. **Part numbers**, if the board will be built: `designer_edit_parts` sets manufacturer, part number and LCSC number. Take them
   from the user or a source you read, never from memory.
8. **Report.** Only what the results confirmed: parts, nets, ERC result, your own choices, and what is still open.

## Change an existing circuit

Change a part instead of deleting it and placing it again: a change keeps its connections and its place on the board.

- Value, reference, part number, do not populate: `designer_edit_parts`.
- Connections: `schematic_connect`; `disconnect` in the same call takes a pin off its old net.
- Name of a net: `designer_rename_nets`. Tracks and net class stay.
- Position in the schematic: `schematic_arrange`.
- The same part in another package: `designer_set_footprint`.
- A different part, for example when one is out of stock: `designer_replace_part`. Read what it says about each pin.

To try a larger change without risk, copy the design first with `designer_copy_design`. Then check as in step 6. If the design
has a board, new and changed parts need placing and routing there too; that is the `lay-out-board` skill.

## Rules for writes

- Give each write its own `action_id`: `<verb>_<key>_<designId>`. For `designer_create_design`, end it with a number, as in
  `create_PowerSupply_1`. After a rejection or a failure, use a new one.
- Additions and changes apply at once. `designer_undo` takes back your own last one, and the user can undo them in OpenPCB.
  A call over a limit changes nothing: send everything again in smaller calls.
- Deletions (`designer_propose_schematic_deletions`) wait for the user. Put everything to delete in one call, the supply
  symbols of a part included. Tell the user to look under "Waiting for your approval" in OpenPCB, then call
  `assistant_await_proposal`. If it is still pending, call it again or go on with work that does not change this design: any
  edit to it makes the waiting deletion impossible to apply. Do not send a deletion again while it waits; take back one that is no
  longer wanted with `assistant_withdraw_proposal`. If it can no longer be applied, read the design first, then propose it once
  more with a new `action_id`.
- If a call was interrupted, read the design before you repeat it. The change may be there already.
- Ids can change with every edit. Read them again before you use them.
