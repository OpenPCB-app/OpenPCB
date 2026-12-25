import type { AiTool } from "agentkit/core";
import type { DesignerPlacedPart } from "../../../../../sdks/designer";
import type { LibraryComponentFootprintVariant } from "../../../../../sdks/library";
import { boardTool, libraryOf, readBoard, readSchematic, refusal, runBoardEdit, type BoardToolDeps } from "./board-edit";
import { BoardInputError } from "./board-model";
import { describeMoves } from "./place-tool";

const MAX_LISTED_FOOTPRINTS = 30;

export function footprintTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "designer_set_footprint", effect: "write",
    description: "Change the footprint (package, size) of placed components to another footprint of the same library component, e.g. 0402 instead of 0603: " +
      "{changes:[{refs:[\"C1\",\"C2\"], footprint:\"0402\"}]}. The component, its value, wires and nets stay, and so do position, side and rotation on the PCB. " +
      "A footprint without a pad for a connected pin is refused. Existing tracks do not follow the new pads; the result lists the ones left behind. " +
      "For another component (other part number, other pins) use designer_replace_part. Undo with designer_undo, editor \"schematic\".",
    properties: {
      changes: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", required: ["refs", "footprint"], additionalProperties: false, properties: {
        refs: { type: "array", minItems: 1, maxItems: 500, items: { type: "string" }, description: "Reference designators, e.g. [\"R1\",\"R2\"]." },
        footprint: { type: "string", description: "Name, label or imperial size code (0402) of a footprint the component has. An unknown one is answered with the list." },
      } } },
    },
    required: ["changes"],
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const circuit = await readSchematic(designer, board.pcb.designId);
      const library = libraryOf(deps.context);
      const known = new Map<string, LibraryComponentFootprintVariant[]>();
      const variantsOf = async ({ componentId, reference }: DesignerPlacedPart) => {
        const footprints = known.get(componentId) ?? (await library.getComponentDetail(componentId))?.footprintVariants;
        if (!footprints) throw new BoardInputError(`The library no longer has the component of ${reference}. Use designer_replace_part.`);
        known.set(componentId, footprints);
        return footprints;
      };
      const chosen = new Map<string, { part: DesignerPlacedPart; footprint: LibraryComponentFootprintVariant }>();
      const notes: string[] = [];
      for (const { refs, footprint: wanted } of args.changes as Array<{ refs: string[]; footprint: string }>) {
        for (const ref of refs) {
          const part = circuit.part(ref);
          if (chosen.has(part.id)) throw new BoardInputError(`${part.reference} is named twice.`);
          const footprint = pickFootprint(part, await variantsOf(part), wanted);
          if (footprint.footprintId === part.footprint.footprintId && !part.footprintStale) notes.push(`${part.reference} had ${footprint.name} already.`);
          else chosen.set(part.id, { part, footprint });
        }
      }
      for (const { footprint } of new Map([...chosen.values()].map((item) => [item.footprint.footprintId, item])).values()) {
        if (footprint.qualification?.reason) notes.push(`${footprint.name}: ${footprint.qualification.reason}`);
      }
      const parts = [...chosen.values()];
      const result = await runBoardEdit(deps, context, designer, input, { toolName: "designer_set_footprint", kind: "designer_schematic_edit", before: board, notes,
        commands: parts.length ? [{ type: "refresh_part_footprint", partIds: [...chosen.keys()], footprintIds: Object.fromEntries(parts.map(({ part, footprint }) => [part.id, footprint.footprintId])) }] : [],
        describe: (after) => ({ footprints: parts.map(({ part, footprint }) => ({ ref: part.reference, footprint_before: part.footprint.name, footprint: footprint.name })),
          ...describeMoves(board, after, board.pcb.placements.filter((item) => chosen.has(item.partId))) }) });
      const blocked = (result.data ?? {}) as { errorCode?: string; errorMessage?: string; ref?: string };
      if (blocked.errorCode !== "FOOTPRINT_PIN_MISMATCH") return result;
      return refusal(context, blocked.errorCode, `${blocked.errorMessage} The component has: ${listFootprints(await variantsOf(circuit.part(blocked.ref!)))}.`, blocked);
    },
  });
}

function pickFootprint(part: DesignerPlacedPart, variants: LibraryComponentFootprintVariant[], wanted: string): LibraryComponentFootprintVariant {
  const key = wanted.trim().toLowerCase();
  const same = (value: string | null) => value?.toLowerCase() === key;
  // By size only when no name fits, and never by the metric code: metric 0402 is imperial 01005.
  const named = variants.filter((item) => item.footprintId === wanted || same(item.name) || same(item.variantLabel));
  const found = named.length ? named : variants.filter((item) => same(item.packageCode.imperial) || item.packageCode.imperial === null && sizeInName(item.name) === key);
  if (found.length === 1) return found[0]!;
  throw new BoardInputError(found.length ? `"${wanted}" fits several footprints of ${part.reference}: ${listFootprints(found)}. Give the full name.`
    : `The component of ${part.reference} has no footprint "${wanted}". It has: ${listFootprints(variants)}. Other sizes need another component (designer_replace_part).`);
}

/** "0603" of L_0603_1608Metric, for a footprint that was stored without its size code. */
function sizeInName(name: string): string | undefined {
  return /(?:^|_)(\d{4,5})_\d{4}Metric/.exec(name)?.[1];
}

function listFootprints(variants: LibraryComponentFootprintVariant[]): string {
  const shown = variants.slice(0, MAX_LISTED_FOOTPRINTS).map((item) => {
    const { imperial, metric } = item.packageCode;
    return `${item.name} (${[imperial, metric && `metric ${metric}`, `${item.padCount} pads`].filter(Boolean).join(", ")})`;
  });
  return `${shown.join(", ")}${variants.length > shown.length ? `, … ${variants.length - shown.length} more` : ""}`;
}
