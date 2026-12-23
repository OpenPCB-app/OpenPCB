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
   package as requirements. `resolved` is not proof: compare the name of each selected part with what you asked for. A match
   with a very low score and no reasons is a different part, so treat yours as missing. Look once more with
   `library_search_components` and a broader term. Then tell the user what is missing; they can import it. Never put in
   another part without saying so.
4. **Place.** Use `designer_propose_schematic_edits` for the parts only, with at most 20 parts per call. Give each part a
   `positionNm` on a wide grid, 76200000 apart in x and y, with five parts to a row. Start well clear of the parts that are
   already there. Leave out power ports and labels: step 5 makes them.
5. **Wire.** Read `designer_get_schematic_connectivity` for the new references and pins. Then connect **every pin to its net by
   name** with `designer_propose_schematic_wires`, with at most 40 wires per call. OpenPCB places the symbols itself. Give a
   signal without a name one of your own:

   ```json
   [
     { "source": "R1.1", "target": { "net": "+5V" } },
     { "source": "R1.2", "target": { "net": "LED_A" } },
     { "source": "D1.2", "target": { "net": "LED_A" } },
     { "source": "D1.1", "target": { "net": "GND" } }
   ]
   ```

   Do not wire pin to pin, and do not leave out the positions in step 4. OpenPCB can then draw a wire across another pin,
   which **joins two nets without any warning**. Every call that wires something also rearranges the whole sheet. In a design
   the user laid out by hand, tell them before you do it.
6. **Check after every wiring call.** Read the connectivity again and compare the pins of **every** net with what you intended,
   the nets that were there before included. ERC does not report joined nets, and a result of `ok` does not rule them out.
   - **Nets are joined, or the result is `partial`:** stop. Tell the user which pins are affected and ask them to undo the
     wiring in OpenPCB. Moving parts or arranging the sheet again does not separate the nets.
   - **The nets are right:** call `designer_run_erc` and fix what it reports. One error you cannot fix: a power input without a
     power output, on a net that a connector or battery feeds. Add no parts for it. Tell the user to select that part in
     OpenPCB and set the pin to **External power source**.
7. **Report.** Only what the results confirmed: parts, nets, ERC result, your own choices, and what is still open.

## Rules for writes

- Give each write its own `action_id`: `<verb>_<key>_<designId>`. For `designer_create_design`, end it with a number, as in
  `create_PowerSupply_1`. After a rejection or a failure, use a new one.
- Additions and changes apply at once, and the user can undo them in OpenPCB. A call over a limit from steps 4 and 5 does
  not: it is cut, and waits for the user. Split a larger circuit into several calls from the start.
- Deletions (`designer_propose_schematic_deletions`) wait for the user. Put everything to delete in one call, the supply
  symbols of a part included. Tell the user to look under "Waiting for your approval" in OpenPCB, then call
  `assistant_await_proposal`. If it is still pending, call it again or go on with work that does not change this design: any
  edit to it makes the waiting deletion impossible to apply. Do not send a deletion again while it waits. If it can no longer
  be applied, read the design first, then propose it once more with a new `action_id`.
- If a call was interrupted, read the design before you repeat it. The change may be there already.
- Ids can change with every edit. Read them again before you use them.
