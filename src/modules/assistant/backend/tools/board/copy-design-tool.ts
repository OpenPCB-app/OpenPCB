import type { AiTool } from "agentkit/core";
import { boardTool, DESIGN_ID, refusal, success, type BoardToolDeps } from "./board-edit";
import { BoardInputError } from "./board-model";
import { designNameOf } from "./rename-tool";

const REFUSED = {
  DESIGN_NOT_FOUND: "This design does not exist any more. Call designer_list_designs.",
  NETS_NEED_REPAIR: "Some tracks of this design have no net. The user has to repair them in OpenPCB before it can be copied.",
  MIRRORED_IMPORT: "This board was imported from KiCad as a mirror image. The user has to import the KiCad project again; copy that.",
} as const;

export function copyDesignTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "designer_copy_design", effect: "write",
    description: "Copy a design under a new name, e.g. {name:\"Motor driver 4 layers\"}, to try a variant while the original stays as it is: other placement, layer count, parts. " +
      "Schematic, board, rules and BOM entries come along; undo history, comments and waived findings do not. " +
      "The session does not move: call designer_use_design with the new designId to work on the copy. A name that exists already is refused, so a repeated call makes no second copy.",
    properties: { name: { type: "string", minLength: 1, maxLength: 120, description: "Name of the copy." } },
    required: ["name"],
    common: DESIGN_ID,
    async execute(context, args, designer) {
      const designId = String(args.designId);
      const name = designNameOf(args.name);
      const designs = await designer.listDesigns();
      const twin = designs.find((design) => design.name.toLowerCase() === name.toLowerCase());
      if (twin) throw new BoardInputError(`A design "${twin.name}" exists already (${twin.id}, changed ${twin.updatedAt}). If an earlier copy call was interrupted, this may be its copy; otherwise choose another name.`);
      const copied = await designer.copyDesign(designId, { name });
      if (!copied.ok) return refusal(context, copied.code, REFUSED[copied.code]);
      const { design, droppedWaivers } = copied;
      const source = designs.find((item) => item.id === designId)?.name ?? designId;
      return success(context, `Copied "${source}" to "${design.name}".`, { status: "copied", designId: design.id, name: design.name, design_revision: design.revision,
        copied_from: { designId, name: source }, next_step: `Call designer_use_design with "${design.id}" to work on the copy.`,
        ...(droppedWaivers ? { notes: [`${droppedWaivers} waived finding(s) of the original are open again in the copy.`] } : {}) });
    },
  });
}
