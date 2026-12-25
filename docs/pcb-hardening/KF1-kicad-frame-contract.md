# KF1 — KiCad coordinate-frame contract

Cross-item contract (H13 / OPENPCB-61, slice OP1). Not a numbered hardening session; see the
"Cross-item contracts" table in `PROGRAM.md`. Binding for every path that moves KiCad geometry into
OpenPCB: footprint import, project import, schematic import, library migration, CoreLibrary packing,
3D, export.

Status: binding and implemented. The pinned `@openpcb/kicad-import` 0.1.2 still copies KiCad's
numbers as they are, so the conversion runs in this repository, at the library intake boundary
(`src/modules/library/backend/import/kicad-footprint-canonical.ts`). A package that exports
`KICAD_FOOTPRINT_TRANSFORM_VERSION` converts for itself, and that module then only passes its result
on. The conversion is never applied twice.

## 1. Frames

| Frame | Axes and units | Angles | Owner |
|---|---|---|---|
| **K**: KiCad source (`.kicad_mod`, `.kicad_pcb`, `.kicad_sch` positions) | +x right, **+y down**, mm with up to 6 decimals (1 nm) | **Visually CCW** (KiCad `RotatePoint` is math-CW in Y-down), degrees, may be fractional, range (-180,180] | file |
| **Ks**: KiCad library symbol (`.kicad_sym` pin/body coordinates) | +y **up**, mm | visually CCW | file |
| **C**: canonical model (DB, commands, DRC, connectivity, export input) | +x right, **+y up**, **integer nm** for persisted world geometry; footprint-local preview geometry in mm (`FootprintRenderModel`, `units:"mm"`) | math-CCW, degrees, normalized to [0,360), fractional allowed | OpenPCB |
| **S**: canvas scene | mm = nm / 1_000_000 (`NM_TO_SCENE`), Y-up | identity with C | renderer |
| **Px**: screen | px, Y-down | camera projection only | camera |
| **3D**: Board3D scene | X = C.x mm, Y = C.y mm, Z up. Board top at z=0, bottom at z=-thickness | Euler about Z = C rotation | `three-d/` |
| **G**: Gerber/Excellon output | `%FSLAX46Y46*% %MOMM*%`, absolute, Y-up, identical numbers to C (no origin shift) | n/a | export (H19) |
| **P**: PnP/CPL | mm, Y-up, board origin = C origin. Bottom-side X is not mirrored | CCW as seen from the side the part sits on, plus the family offset (`export/pnp/rotation-db.ts`): top `offset + rotationDeg`, bottom `offset - rotationDeg` | export |

The canonical frame is Y-up integer nm everywhere. Do not introduce floating-point storage units.

A back-side part is `R(rotationDeg) * M_x` (§3). Seen from the bottom (`x -> -x`) that is
`M_x * R(rotationDeg) * M_x = R(-rotationDeg)`, hence the minus in P. With `rotationDeg = theta_K + 180`
it equals `180 - theta_K + offset`, which is what the public KiCad-to-JLCPCB tools write. The formula is
proven against pad positions (`designer-export.test.ts`); an assembler's placement preview has **not**
confirmed it yet, so the PnP quarantine stays.

## 2. Conversion K to C

`N = diag(1,-1)`.

- Point: `p_C = N * p_K`.
- Angle: `phi_C = norm360(phi_K)`, **sign unchanged**. Exact because `N * RotK(p,theta) = R(theta) * N * p`.
  Only coordinates are negated; angles are not.
- `norm360(d)`: first snap `d` to `round(d)` when `|d - round(d)| < 1e-9`; then
  `((d % 360) + 360) % 360`; then map `360 -> 0` and `-0 -> 0`. Never `Math.round` otherwise.
  Snap **before** the modulo, otherwise `-1e-12` returns 360.
  Required results: `norm360(-1e-12) === 0`, `norm360(359.9999999999) === 0`, `norm360(-0) === 0`.
- A 3-point arc `(start, mid, end)` maps pointwise; its sweep direction reverses automatically,
  which is correct for a reflection.
- Any angle-swept arc representation (KiCad 5 `fp_arc` with `(angle)`, or `PcbOutlineSegment.cw`)
  must negate the sweep, or flip `cw`.
- Integer nm: `x_nm = Math.round(x_mm * 1e6)` and `y_nm = -Math.round(y_mm * 1e6)`. Round **in K**,
  then negate, so a value and its negation round symmetrically. Normalize `-0` to `0`
  (`y === 0 ? 0 : -y`).
- **Pad with drill offset** (KiCad `PAD::ShapePos`: hole at `at`, copper at `at + RotK(offset, alpha)`,
  alpha = pad local angle). Canonical, native convention (copper at `centerMm`, hole at
  `centerMm + R(beta) * drillOffsetMm`):
  - `centerMm = N * (at + RotK(offset, alpha)) = N * at + R(alpha) * N * offset`
  - `drillOffsetMm = -N * offset = (-ox, +oy)`
  - `rotationDeg = alpha`
  - The hole is then at `centerMm + R(alpha) * (-N * offset) = N * at`.
  - The implementation cites `pcbnew/pad.cpp` `ShapePos` at the pinned KiCad tag in a comment. If it
    cannot be cited the rule still ships (it is the documented KiCad behaviour) and drill-offset
    pads stay an open item of A7 (§9) until a kicad-cli reference confirms them.
- **Geometry relation** (used by classification, §6). For transform version 1 the expected canonical
  local centre of raw pad `r` is
  `expectedCentreV1(r) = N * (r.position + RotK(r.drillOffset ?? 0, r.rotation))`.
  Each future transform version defines its own relation here.

## 3. Placement composition

The library footprint local frame is canonical and front-side: `p_c = N * p_K,front`.

- **Front instance:** `world_C = N * at_K + R(theta) * p_c`. So `rotationDeg = norm360(theta)`,
  `mirrored = false`, `layer = F.Cu`.
- **Back instance:** KiCad stores the children already flipped (local `y` negated, pad and text
  local angle negated, layers swapped) and the footprint `theta` as written. Derivation:
  `world_K = at_K + RotK(N * p_K,front, theta)`, hence
  `world_C = N * at_K + R(theta) * p_c'` with `p_c' = N * N * p_K,front = M_x * R(180) * p_c`, which
  gives `world_C = N * at_K + R(theta + 180) * M_x * p_c`. So
  **`rotationDeg = norm360(theta + 180)`, `mirrored = true`, `layer = B.Cu`**.
  - Worked example: a front part at 0 with pad 1 at K-local (-1,0), flipped L/R in KiCad, gives
    theta = 180 and world pad at `at + (1,0)`. With the rule: `M_x * (-1,0) = (1,0)`, then `R(0)`
    gives `(1,0)`. Correct.
  - Independent evidence: the Chickadee board (§8). Treating back-side pad locals as stored (already
    flipped), 44 pad centres land on track or via endpoints; re-flipping them gives 4.
  - The pre-OP importer used `theta` for back-side parts. That is wrong for every back-side part.
- **Pad world rotation** (unchanged in-tree rule): front `phi + beta`, back `phi - beta`, where
  `beta` is the library pad rotation: `beta = alpha_K,front` for `.kicad_mod`, and
  `alpha_abs - theta` (front) or `theta - alpha_abs` (back) when un-placing a board instance.
- **3D back-side model:** KiCad renders the flipped model as `R_z(theta) * diag(1,-1,-1)`, which
  equals `R_z(theta + 180) * diag(-1,1,-1)`. In C the model group gets rotation `phi` and
  **scale `(-1, 1, -1)`**, a proper rotation (det = +1), placed at `z = -thickness`. The flat 2D
  overlay keeps `(-1,1,1)`.
- **KiCad 3D model `(offset)` / `(rotate)` / `(scale)`** (verified in OP6 against KiCad 8.0.4
  `3d-viewer/3d_rendering/opengl/render_3d_opengl.cpp`, `get3dModelsFromFootprint`, lines 966-1037,
  sha256 `1b8836a4…92eebee`): the footprint matrix is `T(x, −y, zpos) * R_z(theta)`, then
  `R_y(180) * R_z(180)` when flipped, then scale to mm; the model matrix is
  `T(offset) * R_z(-rz) * R_y(-ry) * R_x(-rx) * S(scale)`. So `(offset)` is mm
  (`FP_3DMODEL::m_Offset`, `pcbnew/footprint.h:98`) in the Y-up 3D frame and is copied unchanged,
  and `(rotate)` is negated and applied in Z·Y·X order. The render path
  (`three-d/transform-helpers.ts`) applies exactly this to refs carrying `resolvedFileName` (KiCad
  `(model)` blocks); CoreLibrary refs are baked (`transformBaked`, zero rotations) and unaffected.
  The STEP to GLB bake in `@openpcb/step-to-glb` 0.1.3 still applies `(rotate)` un-negated in XYZ
  order; that is a shared-package follow-up.
- **Schematic:** `.kicad_sch` positions are K and `.kicad_sym` locals are Ks (Y-up).
  `world_C = N * at_K + R(theta) * p_s` (verified 91/92 pins on USBtoUART, versus 79/92 for the old
  importer). The `(mirror ...)` mapping is fixed by the corpus pin oracle (OP11,
  `kicad-sch-mirror-oracle.test.ts`) and recorded here when it runs; the USBtoUART schematic has no
  mirrors and says nothing about mirror composition. **The oracle decides.**
  - OP9 implements the mapping derived from KiCad 8.0.4 source (`sch_io_kicad_sexpr_parser.cpp`
    `(at)`/`(mirror)` → `sch_symbol.cpp` `SetOrientation`, mirror applied after rotation in the
    Y-down frame): `(mirror y)` → `rotationDeg = norm360(-theta)`, `mirrored = true`;
    `(mirror x)` → `rotationDeg = norm360(180 - theta)`, `mirrored = true` (OpenPCB `mirrored` =
    negate local x, then rotate). The earlier expectation (`x` → `theta + 180`, `y` → `theta`)
    agrees only at theta = 0. A scratch pin count over the 16 mirrored corpus schematics landed
    x@90 35/36 and x@270 43/43 with the source mapping versus 33/36 and 37/43 with the expectation;
    OP11's oracle remains the binding check.

## 4. Exactly-once rule

Every K datum is converted at **one** site. Everything downstream stores and uses C and never
converts again.

| Data path | The ONE transform site | Everything downstream |
|---|---|---|
| `.kicad_mod` to library (wizard, ZIP, drawn+imported, project ingestion, CoreLibrary batch import) | `canonicalKicadFootprint` in `library/backend/import/kicad-footprint-canonical.ts`, called through `parseImportBundle`; once the package is qualified, `src/frame.ts` in `@openpcb/kicad-import` | stores C. `raw` stays K by contract and is never rendered. Any reader comparing `raw` with `preview` goes through the §2 geometry relation of the preview's stamped transform version |
| `.kicad_pcb` board-instance footprint to library form | `unplaceBoardFootprint` (K to K normalization: un-rotate angles, un-flip back side; `src/shared/kicad-frame/`), then the row above | as above |
| `.kicad_pcb` board items (placements, tracks, arcs, vias, zones, keepouts, outline, board graphics) and `.kicad_sch` positions | `KicadBoardFrame` in `kicad-frame.ts`, called by H14's `frame-port.ts` call sites | C |
| Reference text of one placed footprint in a `.kicad_pcb` (its place is footprint-local, its angle absolute) | `importedReferenceText` in `import/kicad-project/reference-text.ts`, through `KicadBoardFrame` and with the un-placing rules below | `PcbPlacedPart.referenceText`, C |
| Legacy library rows, and rows of an `.opclib` packed before the conversion | `builtins/footprint-frame-repair.ts`: re-derivation from `raw` through the first row, or a plain mirror of the stored model when the source text is gone | C |
| CoreLibrary `.opclib` packed after it | precomputed at pack time through the first row (CL2) | C; intake verifies signature and stamp |
| Snapshots, projections, undo, save/reopen, cloud sync, export | **none** | C |

Guard (test, OP9): `kicad-frame-boundary.test.ts` reads the source of the designer import planner
files and fails if `.yMm` (or a bbox `.minYMm` / `.maxYMm`) is dereferenced outside `kicad-frame.ts`,
`frame-port.ts` or an allowlist of parser files. The pre-H14 importer files (`commit.ts`,
`insert-pcb.ts`, `insert-schematic.ts`) sit on a shrink-only list until H14 routes them through
`frame-port.ts`.

**Un-placing a board footprint** (`src/shared/kicad-frame/board-footprint-unplace.ts`, K to K):
pad/text `(at)` angles in a board file are absolute, so the library angle is `alpha - theta`, negated
on the back side together with local `y`; `fp_text_box` `(angle)` is already footprint-relative.
Back-side pads follow KiCad `PAD::Flip` (8.0.4): drill offset and `rect_delta` y negated, chamfer
top/bottom swapped, layers mapped without inner-layer remap (`FlipLayerMask`); graphics and texts
flip inner layers only with the board copper count. Equal-number pads re-sort into front order so
pad ids `${number}:${index}` match the front form. Flipped graphics and texts are spelled
differently across KiCad versions: 8.0.4 `EDA_SHAPE::flip` swaps segment endpoints and
`PCB_TEXT::Flip` maps a text angle to `180 - a`, while the Chickadee corpus board (back footprints
flipped before KiCad 8, KiCad 5-era timestamps) shows neither. The library form uses pointwise `y`
negation and the pad angle rule for texts, so a text may come out 180 degrees off its KiCad 8
display (copper-irrelevant, H13 E6). `contentKey` ignores those spellings, field texts, uuids and
child order.

## 5. Provenance

Footprint rows carry a frame stamp in `provenance.frame`:

```ts
interface FootprintFrameProvenance {
  frame: "openpcb-y-up";
  origin: "kicad-converted" | "authored";
  transformVersion: number;   // kicad-converted: >= 1; authored: 0
  tool: string;               // "openpcb/kicad-footprint-canonical" | "@openpcb/kicad-import" | "openpcb-editor" | "ipc-7351b" | "parametric:<id>"
}
```

Row classes: `kicad-converted`, `authored`, `placeholder`, `legacy-kicad-ydown`, `ambiguous`. Trust:
`signed-pack`, `geometry-verified`, `markers`.

**Trust principle.** A stamp in `provenance.frame` is a claim, never evidence. Class
`kicad-converted` requires one of: a pack signature that is valid now, or the §2 geometry relation
`preview == expectedCentreV1(raw)`. Trust is re-derived from the row's own data on every
classification, never from `source_id` and never copied. Clones and cloud repacks therefore cannot
launder a stamp: an unsigned row with a lying stamp fails the geometry relation. Stamps whose
`transformVersion` is not in `QUALIFIED_KICAD_TRANSFORM_VERSIONS` (currently `[1]`) are `ambiguous`.

Both producers of `kicad-converted` data stamp every preview they build. The class is computed
whenever a row is read (`import/footprint-frame-class.ts`) and is not stored; a placement snapshot
carries the class its row had. `signed-pack` trust is reserved for packs that ship no `raw`; nothing
grants it yet.

## 6. Qualification and blocking rules

- **Intake is qualification-based.** A KiCad footprint is accepted as `kicad-converted` only if the
  installed package is qualified, the server-built preview carries a matching stamp, and the §2
  relation holds for its raw pads. A footprint whose copper or holes the model can't hold is refused
  with the reason. `library.footprintIntakeQuarantine` still refuses all of it in release builds until
  the user lifts it. A `.opclib` packed before the conversion is converted while it is installed; a
  footprint that can't be proven keeps its geometry and blocks export where it is placed.
- **Legacy data is never auto-flipped in place on designs.** Placed copper is never moved. A design
  is classified from its placements' library snapshots (and a sticky legacy-project-import finding
  for boards imported before this contract); legacy or ambiguous designs are blocked from
  manufacturing export in every build (`export/footprint-frame-gate.ts`, code
  `FOOTPRINT_FRAME_UNQUALIFIED`), and the editor says so in one notice. Resolution is by user command
  under undo (`refresh_part_footprint`) or by re-import of the project. A footprint whose copper reads
  the same in both frames (two pads on the x axis) never blocks; if its library row got back slots, hole
  offsets or pad angles, the part is offered the update (`footprintStale`).
- **Library rows** are rewritten on start-up only when proven legacy, and only after a whole-DB
  snapshot (`<database>.before-footprint-conversion`, written once) plus a per-row backup of the prior
  `data_json` in `library_footprint_frame_backups`. This includes the installed rows of a pack, which
  a re-import would not refresh; the pack file is never touched.
- **SOT-23 transistors of the beta core packs** were wired E-B-C, which only fitted real B-E-C parts
  because the footprint was mirrored. Their pin map is corrected together with the footprint, never
  separately, also in a user's copy of such a part.
- **What the model can't hold but does not refuse is named.** A keep-out area of the footprint, a pad's
  own clearance, mask or paste margin (also when set for the whole footprint) become warnings of the
  footprint; the project import repeats them with the parts they are about.
- `designer.outputQuarantine` (release) stays on until the user signs off. The frame blocker is
  data-driven and independent of any flag.

## 7. Consumers

| Consumer | Rule |
|---|---|
| H14 (project import) | all board and schematic positions go through `KicadBoardFrame`; board-instance footprints are un-placed to library form first; the chosen frame is recorded in the import report |
| H19 (export) | consumes the frame-status verdict as a blocker; Gerber/Excellon numbers are C with no shift |
| H23 (PnP) | owns bottom-side rotation conventions; see §1 note |
| 3D | back-side scale `(-1,1,-1)` (§3) |
| CoreLibrary | packs precomputed C geometry; G-FRAME gate verifies the stamp and the relation |

## 8. Evidence

Scratch checks against the tracked USBtoUART project (KiCad 8.0.4, 19 footprints, front side only,
rotations 0/+-90/180):

| Check | Result |
|---|---|
| Canonical pad = `N * (at_fp + RotK(at_pad_local, theta_fp))` | all 86 numbered copper pads match `%TO.P` identity in `F_Cu.gbr`, max error 3e-14 mm; both NPTH pegs match `NPTH.drl` |
| Pad `at` pre-rotated (alternative B) | 40 mismatches |
| Math-CCW in the Y-down frame (alternative C) | 22 mismatches |
| Pad angles in a board file | absolute: (theta_fp, alpha_pad) pairs (-90, 270), (90, 90), (180, 180) |
| Footprint graphics in a board file | footprint-local and unrotated |
| Schematic pins on wires/labels/junctions | 91/92 with `N*at + R(theta)*p_symbol` versus 79/92 for the old importer |
| USBtoUART drill offsets | none; drill-offset semantics are not numerically verified |

Back side: `0400_laptimer58_Chickadee/semantic.kicad_pcb` in the local, gitignored auto-layout corpus
(20 B.Cu footprints), see §3. Mirrored schematic census over the same corpus: `(mirror x)` at
0/90/270 and `(mirror y)` at 0; KiCad writes only these canonical forms.

## 9. A7 status (open)

| Evidence | Covers | Status |
|---|---|---|
| O1 USBtoUART Gerber/Excellon | front side, 0/+-90/180, NPTH | runs in CI (OP11) |
| O4 Chickadee + corpus | back side (track endpoints), F/B equality | local only, skip in CI |
| Schematic mirror oracle | 4 canonical mirrored orientations | local only, skip in CI |
| O3 `sides` via kicad-cli | full 0/90/180/270 x F/B matrix, drill offset, `.pos` | needs kicad-cli |

A7 stays **open** until `OPENPCB_REQUIRE_KICAD_REF=1` passes on a machine with the corpus and
kicad-cli references, or the user waives O3. Lifting `designer.outputQuarantine` for KiCad-derived
content additionally requires A7 sign-off.

## 10. Revision rule

Any change to the K to C output for the same input bumps `transformVersion` and adds a relation
definition to §2. Existing versions stay qualified until explicitly removed from
`QUALIFIED_KICAD_TRANSFORM_VERSIONS`.
