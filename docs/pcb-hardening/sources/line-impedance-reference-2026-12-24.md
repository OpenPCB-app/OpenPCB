# Source note - what the impedance formulas are worth, 2026-12-24

Evidence for `src/shared/drc/line-impedance.ts`, the kernel behind the `pcb_calculate` tool. The
papers behind the formulas (Hammerstad and Jensen 1980, Kirschning and Jansen 1984, Wheeler 1978,
March 1981, Cohn 1955, Jansen 1978) could not be opened from the build environment. The formulas
come from transcriptions in open source, so each was checked against a field solution of the same
cross-section instead of being believed.

## 1. The reference

`line-impedance-field-solution.py` in this folder solves the electrostatic field of the
cross-section with finite elements. It was checked against the one case with an exact answer, tracks
of zero thickness midway between planes (Cohn 1955, elliptic integrals): it is within 0.003 % for a
single track and 0.004 % for a pair. 37 cases with their results are in
`src/core/backend/tests/fixtures/line-impedance-reference.json`: for every form the lowest, the highest
and some between, four on the JLCPCB stackup and the one of section 3. The tests read that file and the
script recomputes it.

## 2. Deviation of the formulas

All cross-sections inside the stated range that were solved: a grid, random ones, and a search that
starts at the worst of them and changes one length at a time for as long as the deviation grows. The
search matters: for the covered pair the grid and the random ones showed only half of the largest
deviation. Positive: the formula reads too high. `errorPercent` in the code is the larger side, rounded
up. "Typical" is what 95 % of the grid and the random ones stay within.

| Form | Cases | Lowest | Highest | Typical | Stated |
|---|---:|---:|---:|---:|---:|
| `microstrip` | 357 | -0.50 % | +0.35 % | 0.3 % | 0.6 % |
| `covered_microstrip` (mask of er 3.8, or laminate) | 802 | -5.56 % | +5.48 % | 3.3 % | 6 % |
| `stripline`, both planes at any ratio up to 1:8 | 404 | -1.66 % | +2.71 % | 2.2 % | 2.8 % |
| `microstrip_pair`, differential | 584 | -3.97 % | +1.59 % | 1.8 % | 4.2 % |
| `covered_microstrip_pair`, differential | 550 | -5.53 % | +8.26 % | 3.0 % | 8.5 % |
| `stripline_pair`, differential | 931 | -1.98 % | +3.21 % | 2.4 % | 3.3 % |

The covered forms have narrower ranges because the formula counts the cover with the permittivity of the
laminate and does not see that a mask also fills the gap. With a mask of er 3.8 on a laminate of er 6.5 it
was 8.5 % too low for one track and 9.9 % for a pair; with a cover of a third of the gap on er 3 it was
11.5 % too high.

These numbers are about the formula only. JLCPCB states a tolerance of 10 % for controlled impedance
(`jlcpcb-stackup-2026-09-18.md`), and the permittivity, the etch angle and the resin next to the copper
add to it. Loss, dispersion and roughness are not modelled.

A mask that is left out makes the formula read too high. On er 4.4 and with a mask of 0.03 to 0.04 mm, the
field solution with a mask is 4 to 12 % lower for a single track and 12 to 18 % lower for a pair with a gap
of 0.08 to 0.1 mm; on er 3 it is up to 21 % lower. That is why the tool names bare copper as an assumption.

## 3. Formulas that were not taken

Same comparison, KiCad commit `a4429efdb062ab35b4b6c2e3b5d64e8c45832588`,
`common/transline_calculations/`:

- `coupled_stripline.cpp` passes the modulus `k` to an elliptic integral that expects `k` squared. For
  w = s = 0.2032 mm, planes 0.508 mm apart, zero thickness, er 4.3 it gives 61.87 ohm (even) and 48.86 ohm
  (odd). Cohn's exact values are 59.91 and 48.48; the field solution gives 59.91 and 48.47.
- The thickness correction of its coupled microstrip reads up to 28 % too high, its solder-mask
  correction up to 7 %, and Wadell's correction for a stripline off the middle up to 24 % too low.
- The exponential approximation for pairs, `2 Z0 (1 - 0.48 exp(-0.96 s/h))`, which pcb-toolkit 0.1.5
  names after IPC-2141 and checks against Saturn PCB Toolkit: 100.98 ohm for w 10, s 5, h 15, t 2.1 mil,
  er 4.6. The field solution gives 93.81, the formula used here 93.93.

## 4. Current, resistance

- **IPC-2221** `I = k dT^0.44 A^0.725`: limits of 35 A outside, 17.5 A inside, 100 °C and 400 mil from the
  text of KiCad 8, commit `942661fc10e172febf9d9990de2471d4b1020618`.
- **IPC-2152** is a set of charts. The fit is Table 3-1 of D. G. Brooks and J. Adam, "Trace Currents and
  Temperatures Revisited", 2015, as transcribed in KiCad `common/track_width_calculations.cpp`. Standard and
  paper were not read. KiCad's three test values are repeated in our tests.
- **Copper**, 1.724e-8 ohm m at 20 °C and 0.393 % per degree: pcb-toolkit 0.1.5, `constants.rs`. KiCad uses
  1.72e-8. The IACS definition was not read.
