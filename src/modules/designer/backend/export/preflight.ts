import type {
  BomOverride,
  DesignerPcbProjection,
  DesignerSchematicProjection,
  PcbTrace,
} from "../../../../sdks/designer/types";
import {
  collectUnresolvedFootprints,
  unresolvedRefdesList,
} from "../../../../shared/pcb-geometry/unresolved-footprints";
import { overlayTextReadsBackwards } from "../../../../shared/rendering/pcb/artwork/overlay-text";
import { FAB_PRESETS, fabPresetOn } from "../pcb/fab-presets";
import {
  buildBomProjection,
  collectParts,
  sharedReferences,
  sharedReferenceText,
} from "./bom/writer";

/**
 * Export-time preflight: surfaces issues that would silently produce a wrong or
 * fab-rejected bundle but that full-board DRC does not flag — missing outline,
 * holes/traces below the selected fab's minimums, and (for assembly) parts with
 * no orderable part number. Results are appended to the bundle `warnings[]` and
 * shown in the export dialog. Never throws; advisory only.
 */
export function runExportPreflight(
  pcb: DesignerPcbProjection,
  schematic: DesignerSchematicProjection | null,
  overrides: readonly BomOverride[] = [],
): string[] {
  const warnings: string[] = [];

  if (pcb.placements.length === 0) {
    warnings.push("Board has no placed parts. Verify the layout before ordering. Free pads and drawings can still produce artwork.");
  }

  // Preflight has no severity tier (every item is a string); the "Error:"
  // prefix marks this one as blocking — such parts export with no copper/drill.
  const unresolved = collectUnresolvedFootprints(pcb.placements);
  if (unresolved.length > 0) {
    warnings.push(
      `Error: ${unresolved.length} part(s) have no footprint pads and export with no copper or drills: ${unresolvedRefdesList(unresolved, 8)}. Assign footprints before manufacturing.`,
    );
  }

  if (!pcb.board.outline) {
    warnings.push(
      "Board has no outline — Edge.Cuts is empty and the fab cannot route the board profile.",
    );
  }

  const onBoardEdge =
    pcb.overlayTexts.filter((text) => text.layer === "Edge.Cuts").length +
    pcb.overlayShapes.filter((shape) => shape.layer === "Edge.Cuts").length;
  if (onBoardEdge > 0) {
    warnings.push(
      `${onBoardEdge} drawing(s) or text(s) on Edge.Cuts are left out: only the board outline and its cutouts are cut. To cut there, change the outline, or import it with the cutouts from a DXF file.`,
    );
  }

  const preset =
    pcb.board.fabricator !== "custom"
      ? FAB_PRESETS[pcb.board.fabricator]
      : undefined;
  if (preset) {
    const drills = collectDrillDiametersMm(pcb).filter(
      (d) => d > 0 && d < preset.minDrillMm,
    );
    if (drills.length > 0) {
      warnings.push(
        `${drills.length} hole(s) below the ${preset.id} minimum drill ${preset.minDrillMm} mm (smallest ${Math.min(...drills).toFixed(3)} mm).`,
      );
    }
    const minWidthMm = (t: PcbTrace) =>
      fabPresetOn(t.layer, pcb.board)!.minTraceWidthMm;
    const thin = pcb.traces.filter(
      (t) => t.widthMm > 0 && t.widthMm < minWidthMm(t),
    );
    if (thin.length > 0) {
      warnings.push(
        `${thin.length} trace(s) below the ${preset.id} minimum width ${Math.max(...thin.map(minWidthMm))} mm (thinnest ${Math.min(...thin.map((t) => t.widthMm)).toFixed(3)} mm).`,
      );
    }
  }

  const backwards = pcb.overlayTexts.filter(
    (text) => text.layer.endsWith(".SilkS") && overlayTextReadsBackwards(text),
  );
  if (backwards.length > 0) {
    warnings.push(
      `${backwards.length} silkscreen text(s) will read backwards on the board: ${backwards
        .slice(0, 8)
        .map((text) => `"${text.text}"`)
        .join(", ")}${backwards.length > 8 ? ", …" : ""}. Select each one and change Mirrored.`,
    );
  }

  // Assembly intent (schematic present): flag parts that can't be sourced.
  if (schematic) {
    const listed = collectParts(pcb, schematic, overrides).filter(
      (part) => !(part.excludeFromBom && part.excludeFromPosition),
    );
    for (const same of sharedReferences(listed)) {
      warnings.push(`BOM and pick-and-place: ${sharedReferenceText(same)}.`);
    }

    const rows = buildBomProjection(pcb, schematic, overrides).rows;
    const unsourced = rows.filter(
      (r) => !r.dnp && !r.manufacturerPartNumber && !r.lcscPartNumber,
    );
    if (unsourced.length > 0) {
      const sample = unsourced
        .slice(0, 8)
        .map((r) => r.refdesList)
        .join(", ");
      warnings.push(
        `${unsourced.length} BOM line(s) have no MPN/LCSC part number and cannot be auto-sourced for assembly: ${sample}${unsourced.length > 8 ? ", …" : ""}.`,
      );
    }
  }

  return warnings;
}

function collectDrillDiametersMm(pcb: DesignerPcbProjection): number[] {
  const out: number[] = [];
  for (const via of pcb.vias) if (via.drillMm > 0) out.push(via.drillMm);
  for (const placement of pcb.placements) {
    for (const pad of placement.footprint.preview?.pads ?? []) {
      const d = pad.drillDiameterMm ?? 0;
      if (d > 0) out.push(d);
    }
  }
  for (const hole of pcb.freeHoles)
    if (hole.drillMm > 0) out.push(hole.drillMm);
  for (const pad of pcb.freePads) {
    if (pad.drillMm !== null && pad.drillMm > 0) out.push(pad.drillMm);
  }
  return out;
}
