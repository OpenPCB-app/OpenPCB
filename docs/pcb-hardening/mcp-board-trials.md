# Board trials through MCP for PR 26

Both designs reached a 14-file manufacturing preview with zero open connections. **Neither board
is ready to order.** In particular, verify the module land pattern and antenna environment on the
node, and the high-current loop and dissipation on the motor switch.

## Scope and reproducibility

These were scripted MCP clients against isolated OpenPCB test runtimes with writes enabled.
Every design read and edit used a tool call. No database edits or renderer commands were used.
This exercises the protocol and the tool responses. Testing a signed-in Claude Code or Codex
session on a user's machine is a separate qualification.

1. Create and select a design. Use `library_create_component` for the trial parts, place them,
   read the summary, edit values, then call `schematic_connect`, `designer_set_pin_intent` and
   `designer_run_erc`. Declare the supply connector as a power source.
2. Set two layers, board centre (0, 0), board dimensions and a Power class. Use the existing
   JLCPCB two-layer preset. Place parts, add a solid back ground zone, and route the named nets.
   Permit replacing copper only on those nets with `may_remove`. Run DRC after routing.
3. For the motor board, apply the five edits below and reroute. Check the board state, pads,
   unrouted list, DRC, layout review, BOM, board and schematic pictures, then request the
   manufacturing preview. The preview does not qualify a board for release.

Trial dimensions, loads, values and placement are design assumptions. Pad geometry was simplified
from KiCad's 9.0.2 library packages (R and C 0805 2012Metric, SOT-23, D_SMA, vertical 1×02
2.54 mm header and ESP32-C3-WROOM-02). These are test components. Verify the exact parts,
manufacturing drawings, polarity, courtyards, paste windows and thermal design before reuse.

| Final check | Wi-Fi node | Motor switch |
| --- | ---: | ---: |
| MCP calls in the successful trial | 26 | 33 |
| Components | 10 | 9 |
| Connections routed | 18 / 18 | 13 / 13 |
| Tracks / vias | 18 / 4 | 12 / 3 |
| ERC errors / warnings / info at wiring | 0 / 0 / 1 | 0 / 0 / 0 |
| Final DRC errors / warnings | 0 / 1 | 0 / 1 |
| Layout review findings | 6 | 5 |

## Battery Wi-Fi node

The assumed battery pack provides **regulated 3.3 V**. Never connect this test design directly
to an unregulated lithium cell. The 40 × 34 mm board has a 0.5 A trial Power class, 100 nF
and 10 µF beside the module supply, 10 kΩ and 1 µF at EN, 10 kΩ pull-ups on IO2, IO8 and IO9,
and a header to ground IO9 for boot. Unused signals have explicit no-connect intent.
The module has no dedicated programming interface on this board.

The two-sided antenna keepout came from the library footprint, translated and clipped to the
board at x = −14…14 mm, y = 10…17 mm. It excludes pads, tracks, vias and pours. The first
layout put C1 and C2 into the keepout. Moving them exposed courtyard overlaps. Placing both
below the antenna on the supply side resolved those errors. The IO8 portal wire still earned
an informational ERC finding about its path. Four labels (R1, C1, C2, U1) overlap via holes.
The mask opening is 0.0823 mm from a 3V3 trace on the same net, below the preset's 0.0900 mm
check. That can expose extra copper even without a short.

The long supply branch to the far pull-up, the battery's transient response and the RF clearance
outside the board still need review. The trial used one central 2.9 × 2.9 mm ground land and
omitted the segmented paste pattern and thermal via array. Check the
[Espressif module datasheet](https://www.espressif.com/sites/default/files/documentation/esp32-c3-wroom-02_datasheet_en.pdf)
and the actual enclosure before treating the antenna or land pattern as qualified.

## Two-layer motor driver

The trial is a single-direction 5 V low-side PWM switch. AO3400A source goes to ground,
drain to SW and gate to the PWM input through R1, with R2 to ground. The motor connects
between VM and SW. SS14 cathode goes to VM and anode to SW. The input has 100 nF and 10 µF.
The baseline was 32 × 24 mm and had no DRC findings.

The five changes were chosen for the trial. Each was applied through MCP before the second route.

| Change | Before | After |
| --- | --- | --- |
| Gate resistor R1 | 100 Ω | 47 Ω |
| Gate pull-down R2 | 100 kΩ | 10 kΩ |
| Power class for VM, SW and GND | 0.5 A | 0.8 A |
| Outline | 32 × 24 mm | 30 × 22 mm |
| PWM header J3 | (−12, −7) mm, 0° | (−12, −5) mm, 180° |

After shrinking the outline, D1's silkscreen text falls outside the board. The layout review
also found R2 printed over a via and gaps under VM and SW near J2 measuring 1.4659 and 1.3548 mm.
Both boards retained an unused GND class and had no mounting holes. Neither review returned a
current measurement. Assigning a current to a class does not validate the actual load.

D1 is close to the motor connector. The bypass capacitors are back at the input, well away from
the switch. Shorten the switching loop and check the return path around J2. Verify stall and
recirculation currents, diode surge rating, actual gate drive, MOSFET safe operating area, heat
rise and supply transients before fabrication. No bench or RF tests were performed.
