---
name: check-bom
description: Check the bill of materials of an OpenPCB design for lines that block ordering or assembly. Use when the user asks about the BOM, part numbers or ordering in OpenPCB.
---

# Check a BOM in OpenPCB

1. Find the design with `designer_list_designs` and pin it with `designer_use_design`.
2. Read `designer_get_bom`. If the result says that it was cut, get the rest before you count anything.
3. List the lines that block an order: neither a manufacturer nor an LCSC part number, no footprint, no value where the part
   needs one, or a warning in the BOM itself. Lines marked as do not populate (`dnp`) block nothing; list them apart.
4. List separately what looks wrong but is your own judgement: the same part under two values, or a value that does not
   fit the package. Give the reason.
5. Give the totals: lines, parts, lines ready to order, lines blocked.

Never invent a part number, price, stock or supplier. If the user wants one suggested, say where it comes from and that they
have to check it.

Files are saved by the user, not by you:

- **The BOM:** with **Export** in the BOM view of the design.
- **Gerbers, drills and placement:** with **Export…** in the toolbar of the PCB editor, then **Download ZIP**. Before you send
  the user there, call `designer_run_drc`, because DRC errors hold up the download, and then `designer_export_manufacturing`
  for the list of files, the warnings of the export and the state of the DRC. If the export is reported as unavailable, it is
  unavailable in the PCB editor too: say so.
