import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AiTool } from "agentkit/core";
import type { DesignerExportFiles, DesignerStoredDrcState } from "../../../../../sdks/designer";
import { appDataDirectory } from "../../app-data-directory";
import { boardTool, DESIGN_ID, refusal, success, type BoardToolDeps } from "./board-edit";

/** Writes only below the application's own folder: the caller gets the path, but does not choose it. */
export function saveExportTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "designer_save_manufacturing_files", effect: "write",
    description: "Export the board for manufacturing and save the files on this computer: Gerbers, Excellon drills, BOM, pick-and-place file, and a ZIP with all of them. " +
      "Returns the folder, the file names, warnings, and whether the last DRC passed. The design is not changed. " +
      "Check first: run designer_run_drc and pcb_review, and call designer_export_manufacturing to see the warnings without saving. Tell the user the folder and every open warning; ordering is up to them.",
    properties: {},
    common: DESIGN_ID,
    async execute(context, args, designer) {
      const designId = String(args.designId);
      let exported: DesignerExportFiles | null;
      try {
        exported = await designer.getManufacturingExportFiles(designId);
      } catch (error) {
        const reason = exportRefusalMessage(error);
        if (reason === null) throw error;
        return refusal(context, "not_exportable", `Nothing was saved: ${reason.replace(/\.?$/, ".")}`);
      }
      if (!exported) return refusal(context, "design_not_found", "This design has no board. Call designer_list_designs.");
      const { summary: { bundleName, warnings, drc, files }, revision } = exported;
      // Two designs can have the same name.
      const folder = join(appDataDirectory(), "exports", `${bundleName}-${designId.slice(0, 8)}-rev${revision}`);
      await mkdir(folder, { recursive: true });
      const zipName = `${bundleName}.zip`;
      await Promise.all([...exported.files.map(({ fileName, text }) => writeFile(join(folder, fileName), text)), writeFile(join(folder, zipName), exported.zip)]);
      const verdict = drcStateText(drc);
      return success(context, `Saved ${files.length} files and ${zipName} to ${folder}. ${verdict}`, { status: "saved", folder, zip: zipName, design_revision: revision,
        files: files.map(({ fileName, bytes }) => ({ name: fileName, bytes })), drc: { state: drc.state, text: verdict }, ...(warnings.length ? { warnings } : {}) });
    },
  });
}

/** The export refuses a board that cannot be made as drawn (422): an answer about the design, not a failure. */
export function exportRefusalMessage(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const { status } = error as Error & { status?: unknown };
  return status === 422 ? error.message : null;
}

export function drcStateText(drc: DesignerStoredDrcState): string {
  switch (drc.state) {
    case "not_run":
      return "DRC was not run on this board. Run designer_run_drc before the board is ordered.";
    case "stale":
      return "The last DRC does not fit this board: something changed since. Run designer_run_drc again before the board is ordered.";
    case "failed":
      return `DRC failed with ${drc.errors} error(s)${drc.unchecked > 0 ? ` and ${drc.unchecked} check(s) that did not finish` : ""}. Do not order this board before they are fixed.`;
    case "passed": {
      const skipped = [
        ...(drc.waived > 0 ? [`${drc.waived} waived violation(s)`] : []),
        ...(drc.ignoredRuleClasses.length > 0
          ? [`these checks switched off: ${drc.ignoredRuleClasses.join(", ")}`]
          : []),
      ];
      return `DRC passed with ${drc.warnings} warning(s)${skipped.length > 0 ? `, with ${skipped.join(" and ")}` : ""}.`;
    }
  }
}
