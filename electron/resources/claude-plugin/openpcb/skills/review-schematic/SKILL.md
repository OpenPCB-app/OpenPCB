---
name: review-schematic
description: Review an OpenPCB schematic for electrical mistakes, without changing it. Use when the user asks to review, check or audit a schematic in OpenPCB.
---

# Review a schematic in OpenPCB

Change nothing during a review. Offer fixes at the end, and make them only when the user agrees.

1. Find the design with `designer_list_designs` and pin it with `designer_use_design`.
2. Read `designer_get_design_summary`, then `designer_get_schematic_connectivity`. If a result says that it was cut, use the
   way it names to get the rest. If you cannot, say which part you did not review.
3. Call `designer_run_erc`.
4. For each IC and connector, read `designer_get_part_detail` for its pins and nets, and `library_get_component_detail` for what
   the library knows about it.

Report two separate groups, the most serious first. Name the part, pin and net each time.

- **ERC results:** exactly what `designer_run_erc` reported.
- **Your own observations:** first, nets that look joined by mistake, such as both pins of a resistor or a supply and a signal
  in one net. ERC does not report those. Then for example a missing decoupling capacitor, a reset or open-drain line without
  a pull-up, a swapped pair, or a value that does not fit its job. Give the evidence for each. If it depends on a datasheet or on
  operating conditions you do not have, say so, and ask instead of assuming.

Never present an observation as an ERC result. "ERC found nothing" does not mean that the circuit works; do not say it does.
