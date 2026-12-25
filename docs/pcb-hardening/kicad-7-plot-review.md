# KiCad 7 plot review for PR 26

**Keep manufacturing export and KiCad intake in quarantine.** All eight demo drill sets matched.
Several drawings, custom footprints and parts of copper fills did not survive the round trip. A
downloadable export and zero DRC errors cannot establish equivalence to the original board.

## Method

The references were the KiCad 7.0.11 demos and the board fixtures from the
[7.0.11 QA tree](https://github.com/KiCad/kicad-source-mirror/tree/7.0.11/qa/data).
The source files and derived plots stayed outside this repository. For each demo, use the matching
project, board and schematic sheets. Plot the saved board in KiCad without editing or refilling it.

```sh
kicad-cli pcb export gerbers --no-protel-ext --layers F.Cu,B.Cu,F.Mask,B.Mask,F.Paste,B.Paste,F.Silkscreen,B.Silkscreen,Edge.Cuts -o "$ref/" "$board"
kicad-cli pcb export drill --format excellon --excellon-separate-th --excellon-units mm -o "$ref/" "$board"
```

OpenPCB used Bun 1.3.0, the designer runtime, `commitKicadProject` with a ZIP of the original
project, then the Gerber export HTTP route. Keep the import warnings. OpenPCB reconstructs and
refills zones. Therefore the differences below include both import and plotting.

- Compare Excellon as multisets, separating plated and non-plated tools. Match the tool diameter
  exactly, ignore slot direction, and compare hole centres or both slot endpoints in original board
  coordinates. The two decimal formats round to 0.001 and 0.0001 mm. The sum of their half steps
  is 0.00055 mm per axis. This comparison tolerance changes no design rule.
- Use gerbv 2.10.0 to render each corresponding pair white on black, same origin and pixel size,
  with the reference Edge.Cuts bounds expanded by 3 mm. Use the smaller of 1016 dpi and the integer
  dpi fitting the longest dimension in 1950 pixels. For each layer pair count pixels brighter than
  127 in exactly one image, divided by those in either image. Two blank layers score zero.
  The mask measure compares openings. Gerbv warned about X2 attributes on both inputs.
  This check cannot prove subpixel clearances, attribute parity or electrical continuity.

## Demo results

Every PTH and NPTH count below matched with zero missing and zero extra drill records.
Image columns give **front / back differences in percent**. The zeros include empty paste layers.

| Board | dpi | PTH | NPTH | Mask | Paste | Copper | Silk |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| StickHub | 1016 | 87 | 1 | 8.329 / 6.187 | 0.480 / 1.195 | 0.459 / 2.469 | 41.925 / 65.848 |
| ecc83-pp | 852 | 33 | 0 | 0 / 0 | 0 / 0 | 0 / 0.150 | 16.495 / 0 |
| ecc83-pp_v2 | 912 | 34 | 0 | 0 / 0 | 0 / 0 | 0 / 0.174 | 15.415 / 0 |
| flat_hierarchy | 298 | 248 | 6 | 0 / 0 | 0 / 0 | 11.881 / 1.879 | 33.180 / 0 |
| interf_u | 407 | 401 | 0 | 0 / 0 | 0 / 0 | 0.829 / 1.814 | 16.760 / 0 |
| pic_programmer | 298 | 244 | 7 | 0.016 / 0.403 | 0 / 0 | 12.271 / 1.983 | 26.620 / 100 |
| sonde xilinx | 573 | 77 | 0 | 0 / 0 | 0 / 0 | 12.235 / 1.904 | 24.848 / 5.716 |
| test_pads_inside_pads | 783 | 13 | 0 | 0 / 0 | 0 / 0 | 0 / 0 | 17.350 / 0 |

## Findings

1. **Mask and stencil.** StickHub originally differed by 13.174 / 14.215% on mask and
   5.924 / 21.854% on paste. Pad and footprint overrides were being discarded. A regression now
   checks both sides of a synthetic 1 × 0.6 mm pad. A 0.03 mm mask margin gives 1.06 × 0.66 mm.
   A −0.02 mm paste margin and −10% ratio give 0.76 × 0.44 mm because each edge moves by
   the absolute margin plus the ratio times that axis. Mirroring must swap faces exactly once.
   The H1 slot also exposed loss of a local opening margin when an NPTH pad became a drill.
   The drill and its mask opening are separate geometries. Check both faces in the DFM mask index.
2. **Lost artwork.** Removing only the nine unsupported front mask drawings from a temporary
   StickHub control reduced the front mask difference to 0.351%. The back still differs around
   the refused custom jumper JP1 and mask logos. The project tents all 87 vias. Check the
   `viasonmask` setting and the mask layers independently of the drill count. Free pads cannot
   represent every paste ratio. Review intake warnings before using a stencil.
3. **Copper and silk.** The import reports omitted copper drawings on flat_hierarchy, interf_u,
   pic_programmer and sonde xilinx. Inspect omitted text as copper too. The 100% back silk
   difference on pic_programmer means 233 reference pixels and none in OpenPCB. Stroke shapes,
   mirroring, positions and missing elements all affect silk comparisons. Inspect polarity marks
   and pin 1 independently of the text score.
4. **Zone geometry.** Follow the [pour contract](04-copper-pour-contract.md). A round thermal pad
   uses diagonal spokes. With `thruHoleThermal`, surface pads flood. The minimum-width pass can
   round corners, but there is no extra decorative radius. The arc tolerance is 0.002 mm.
   Both ecc83 variants agree on front copper and still differ on the poured back. StickHub J9
   reports a pad-level connection override that intake cannot keep. KiCad zone smoothing and the
   fate of unconnected layers can differ too. Inspect actual spoke connectivity and clearances,
   even when the changed area is small. The raster scores do not isolate these causes.

## Adversarial board-only fixtures

For boards lacking a schematic, use an empty sheet only to exercise intake. Missing project
settings likewise cannot stand in for the original design. Seven legacy inputs were refused
at intake (issue5102, issue5320, issue5978, issue6039, issue8909, notched_zones, tracks_arcs_vias).
All five other HTTP exports returned 422 for unqualified net identity. That refusal is important.

Isolated writer tests on four projections showed why copying plots from this stage would be unsafe.

- **issue14130** lost seven NPTH holes when P2 was refused for copper around a non-plated hole.
- **issue14559** retained 456 of 773 plated hits. The warnings include unsupported custom copper
  on J402 and covered pads on Q1101. Refusing a footprint can lose all its other holes too.
- **issue5990** matched 210 plated and five non-plated hits but differed by 8.242% on front paste.
- **intersectingzones** matched its one plated hit. Its unresolved nets make a copper comparison
  unsuitable for validating zone priority. The six-layer issue18 did not yield a writer comparison.

No QA fixture qualified for fabrication. Decisions on blocking incomplete slots and importing
footprint keepouts remain with the maintainers.
