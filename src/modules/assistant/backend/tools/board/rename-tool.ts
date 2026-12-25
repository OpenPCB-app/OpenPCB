import type { AiTool } from "agentkit/core";
import { boardTool, DESIGN_ID, success, type BoardToolDeps } from "./board-edit";
import { BoardInputError } from "./board-model";

export function designNameOf(value: unknown): string {
  const name = String(value).trim();
  if (!name) throw new BoardInputError("The name is empty.");
  if (/\p{Cc}/u.test(name)) throw new BoardInputError("The name has a line break or another control character.");
  return name;
}

export function renameTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "designer_rename_design", effect: "write",
    description: "Rename a design (project, board), e.g. {name:\"Motor driver rev B\"}. Only the name changes, not the circuit or the board; exported files are named after it. " +
      "There is no undo: to go back, rename it again to name_before. List the designs with designer_list_designs.",
    properties: { name: { type: "string", minLength: 1, maxLength: 120, description: "The new name." } },
    required: ["name"],
    common: DESIGN_ID,
    async execute(context, args, designer) {
      const designId = String(args.designId);
      const name = designNameOf(args.name);
      const designs = await designer.listDesigns();
      const before = designs.find((design) => design.id === designId)?.name;
      if (before === undefined) throw new BoardInputError(`Design '${designId}' not found.`);
      const twins = designs.filter((design) => design.id !== designId && design.name.toLowerCase() === name.toLowerCase()).map((design) => design.id);
      const facts = { designId, name, name_before: before, ...(twins.length ? { notes: [`Other designs have this name too: ${twins.slice(0, 5).join(", ")}. Use ids to tell them apart.`] } : {}) };
      if (before === name) return success(context, `The design is called "${name}" already.`, { status: "unchanged", ...facts });
      await designer.updateDesign(designId, { name });
      return success(context, `Renamed "${before}" to "${name}".`, { status: "renamed", ...facts });
    },
  });
}
