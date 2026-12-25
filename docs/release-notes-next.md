# Release notes for the next version

Draft for the maintainer, to be copied into `.github/RELEASE_TEMPLATE.md`. These changes are pending release. Notes for features behind a development flag are marked.

## Check your existing designs

These changes can make an existing design look different or report new findings.

- **Footprints imported from KiCad were mirrored.** The library is corrected once, at the first start; the original data
  is kept. Boards that already use such a footprint show a notice. Update the parts there and look at the routing: tracks
  are never moved for you, and export is refused until the parts are updated.
- **Low resistor values.** `5mΩ`, `5mohm` or `1m` was stored as megohms. Values that were stored wrongly are not changed.
  Check shunt and other low-value resistors.
- **Bottom side in the pick-and-place file.** The rotation of parts on the bottom is corrected. If you corrected it by
  hand, stop doing so, and check the assembler's preview.
- **Text on the bottom silkscreen** is mirrored so that it reads correctly on the board. Older text that was not mirrored
  now shows as it will be printed. Select it and turn on Mirrored.
- **Run DRC and ERC once.** Both find more, so older results are marked as out of date. Typical new findings: the tab of a
  regulator that is not joined to its pin, copper close to a drilled hole, unconnected pins, net names used only once.
- **Copper zones no longer leave necks** that are narrower than their minimum width. Copper that was reached only through
  such a neck now shows as an open connection.
- **Parts with several units** (dual op-amps, logic gates) that you placed earlier have overlapping units. ERC marks them.
  Place them again.

## Schematic

- Parts with several units can be used. L asks for the net name first. X mirrors, Ctrl+D duplicates, W starts a wire,
  R and Shift+R turn a part while you place it.
- When an edit joins two nets, a message names them. A net can be named from its wire.
- Automatic wires go around pins and part bodies.
- Large sheets respond much faster. Finding the nets of 2,000 parts takes about 0.3 seconds instead of 8.
- Arcs in symbols and footprints are drawn on the right side, in the editors and in the library pictures. Many were drawn
  as the other part of their circle. Manufacturing files were not affected.
- Unused pins can be marked as no-connect with one click, or all at once for a part.
- The electrical check covers unconnected pins of every type, driver conflicts, duplicate references, loose wire ends, two
  names on one net and missing footprints.
- Values can be typed as `4k7`, `2R2`, `100n` or `10k 1%`. Other text stays as typed.

## Board

- One pin can own several pads, such as the lead and the tab of a regulator.
- **Autoroute, on your own computer.** One button lays all open connections, or only those of your selection, without a
  network. It says which connections stayed open, why, and what to do. One undo takes the whole route back.
- A wide track leaves a fine-pitch pad on a short narrower piece. An inner plane stays whole while there is another way.
- New tracks take width and net from their net class and from the copper they start on.
- Tracks and vias can be selected on every visible layer and edited in the side panel: width, size, layer and net.
- A part selected in the schematic is selected on the board, and the other way round.
- Net names show on pads and tracks. "Tidy names" places the printed names of all parts.
- Undo after deleting a part brings it back to its place, rotation and side.
- Net classes can have a current and a voltage; DRC then checks width and spacing, and says when it could not check.
- Boards with copper zones respond about three times as fast, and the app is blocked far less.
- Board check messages are clearer. Open connections name their pads, overlapping holes say by how much, and mask findings
  say whether solder can join two nets. A differential pair may leave its gap within its own allowed uncoupled length.
- New boards open the solder mask 0.05 mm around a pad, so parts with 0.5 mm pitch keep mask between their pads. Stored
  boards keep their value.
- Fabricator limits also apply inside one part. New boards keep copper 0.25 mm away from holes without plating.
- **The board check finds more real faults.** Its results were compared with KiCad 7 on 84 real boards and about 290
  generated ones. New are tracks and vias that reach no pad, short leftover tracks, narrow copper necks, solder-mask
  openings of two nets that run together, and copper areas that stop just short of a rounded pad. A board that passed
  before can show new findings. Tracks with arcs no longer give false "acute angle" warnings.
- The two nets of a differential pair may come as close as the gap stated for the pair, or for their net class, even
  when the class asks for more distance to other copper.
- Ground pins that sit close together keep their thermal spokes. Before, the gap around one pin could cut off the next.
- Copper without a net keeps the clearance of the default net class.
- "Remove islands: always" no longer empties a copper zone that nothing touches yet, such as a plane before its first via.

### Cloud routing snapshots

- Rebuild cached pour snapshots before comparing routes across versions. The island ID hashes the
  normalized rings. With the new fill, the reference board with a free hole has 20 outer vertices
  and 69 hole vertices, previously 48 and 46. Its ID changes from `pour-05b59122ec5b86e9` to
  `pour-8b7127475fd8539b`. The hash algorithm and snapshot format stay the same.

## Library, import and manufacturing files

**KiCad intake and manufacturing export remain in release quarantine.** Check the import report and
compare the plotted files with your original. The [KiCad 7 comparison](pcb-hardening/kicad-7-plot-review.md)
found missing artwork and footprint details even on boards whose drill files matched.

- Board thickness, mask and paste margins and via tenting now follow the imported project more closely.
  Local pad and footprint settings affect mask openings and stencil sizes on both sides. Check the
  warnings for unsupported custom pads, board graphics and free-pad paste ratios.
- Supported footprints with no schematic component become free pads, holes and drawings. Check that
  all mechanical features survived, especially slots and unplated holes.
- Recheck filled copper before ordering. Round pads use diagonal thermal spokes, and the through-hole
  thermal setting connects surface pads solidly. The fill has no extra corner rounding and uses a
  finer 0.002 mm arc tolerance.
- The general BOM now lists do-not-populate parts as DNP unless they are excluded from the BOM.
  Assembly placement still omits them. Export warns when the board has no placements.

- KiCad project import keeps nets, pads, rules, outline arcs and the settings "do not populate" and "exclude from BOM".
  Every imported pad is compared with the source, and a difference is reported.
- KiCad schematics import as the same circuit. This was checked pin by pin against KiCad 7 on 87 projects. Repeated and
  nested sheets, buses, hidden power pins, multi-unit parts, alternate gate drawings and pin functions, and parts without
  a footprint all arrive. No-connect markers and power flags become pin settings.
- When a folder holds several boards, the one with the project's name is imported.
- Text and drawings on the silkscreen of a KiCad board are imported. Drawings on copper or solder mask are not; the
  report names each one with its position.
- Imported KiCad boards keep more of their rules: net classes given by a pattern such as `USB_*`, classes finer than the
  default, the gap of differential pairs, the smallest copper connection, solder-mask web and silkscreen distance. Zones
  are filled with the clearance of the project. A board without an outline gets a rectangle around its copper.
- A KiCad footprint that would lose copper is refused, with the pads named. Other details that a footprint loses, such as
  its own keep-out area, are listed.
- The BOM keeps parts without a value and parts with different tolerances apart. Costs use each part's own price.
- Parts can be left out of the BOM or the pick-and-place file.
- Mirrored outlines, splines and ellipses in DXF files import with the right shape.
- Exporting the same revision twice gives identical files.

## Home screen

- A design can be renamed and duplicated from its menu.

## Agents (development flag `mcp.server`)

Claude Code, Codex and other MCP clients can now take a design from an idea to checked manufacturing files:

- find or create library parts, place and connect them, and change values, part numbers and footprints;
- set the board, layers, rules, net classes, zones and keepouts;
- place, route and re-route, with a report that says what blocked a connection and where;
- lay differential pairs side by side, match lengths with meanders, and join zones with stitching vias;
- calculate instead of guessing: track width, vias, voltage drop, spacing, impedance and resistor dividers. Each answer
  names its formula and how far it can be off;
- run ERC, DRC and a layout review, look at pictures of both sheets, and undo their own steps;
- save the manufacturing files.

Each call is one undo step. Deleting zones, keepouts, holes, parts and schematic items waits for your approval. Removing
tracks and vias and replacing a part apply at once and can be undone.

Routing sizes tracks for the current on each layer and reports width changes. Rule edits distinguish
an effective reduction in clearance from one still covered by the board minimum. Length tuning can
apply the members that fit and explain why others could not be tuned. Loop findings point to the
copper to inspect. Unsupported via types are refused before editing.

A refused wiring request leaves the sheet in place. Schematic positions in nanometres require whole
numbers. A verified exchange of two dedicated signal portals can keep both connections without a
deletion. After an approved schematic deletion, check the receipt for open connections and loose copper
at the resulting revision. If the desktop connection drops during a call, inspect the result before
trying again. The bridge avoids replaying an edit whose outcome is unknown.

## Known limits

- Parts can be turned in steps of 90° only.
- Pin headers of the current core library lie flat in the 3D view. Manufacturing files are not affected.
- Small library parts have thin silkscreen close to their pads. DRC lists these warnings apart from those of the layout.
