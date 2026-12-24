import type { AiTool } from "agentkit/core";
import type { DesignerPlacedPart, DesignerReplacePartCommand, DesignerSDK } from "../../../../../sdks/designer";
import type { LibraryComponent, LibrarySDK } from "../../../../../sdks/library";
import { matchPins, pinLabel } from "../../../../../shared/domain/pin-match";
import { boardTool, libraryOf, readBoard, readSchematic, refusal, runBoardEdit, type BoardToolDeps } from "./board-edit";
import { BoardInputError } from "./board-model";
import { describeMoves } from "./place-tool";
import type { SchematicModel } from "./schematic-model";

interface Replacement { refs: string[]; component: string; pin_map?: Record<string, string> }
interface Swap { part: DesignerPlacedPart; component: LibraryComponent; pinMap?: Record<string, string> }
type Swaps = Map<string, Swap>;

const MAX_PINS = 80;

export function replacePartTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "designer_replace_part", effect: "write",
    description: "Replace (swap, exchange) placed components with another library component, e.g. a part that is out of stock with an alternative: " +
      "{replacements:[{refs:[\"U1\"], component:\"AP2112K-3.3\"}]}. Reference, value, position, rotation, wires and nets stay, also position, side and rotation on the PCB. " +
      "Pins are matched by name, and by number where the names say nothing; settle the rest with pin_map, old pin to new pin, e.g. {\"3\":\"EN\"}. " +
      "Refused when a connected pin has no counterpart or no pad. Compare pin_changes with the datasheet, and try it with dry_run first. " +
      "The BOM takes the part number of the new component. Find components with library_search_components. For another package of the same component use designer_set_footprint. " +
      "Undo with designer_undo, editor \"schematic\".",
    properties: {
      replacements: { type: "array", minItems: 1, maxItems: 50, items: { type: "object", required: ["refs", "component"], additionalProperties: false, properties: {
        refs: { type: "array", minItems: 1, maxItems: 200, items: { type: "string" }, description: "Reference designators, e.g. [\"C1\",\"C2\"]." },
        component: { type: "string", description: "Component id or exact name in the library." },
        pin_map: { type: "object", additionalProperties: { type: "string" }, description: "Old pin to new pin, by number or name. Only for pins that are not matched right by themselves." },
      } } },
    },
    required: ["replacements"],
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const circuit = await readSchematic(designer, board.pcb.designId);
      const library = libraryOf(deps.context);
      const swaps: Swaps = new Map();
      const names = new Map<string, string>();
      for (const { refs, component: wanted, pin_map: pinMap } of args.replacements as Replacement[]) {
        const component = await findComponent(library, wanted);
        for (const ref of refs) {
          const part = circuit.part(ref);
          if (swaps.has(part.id)) throw new BoardInputError(`${part.reference} is named twice.`);
          swaps.set(part.id, { part, component, ...(pinMap ? { pinMap } : {}) });
          if (!names.has(part.componentId)) names.set(part.componentId, (await library.resolveComponent(part.componentId))?.name ?? part.symbol.name);
        }
      }
      const command: DesignerReplacePartCommand = { type: "replace_part", replacements: [...swaps].map(([partId, { component, pinMap }]) => ({ partId, componentId: component.id, ...(pinMap ? { pinMap } : {}) })) };
      const result = await runBoardEdit(deps, context, designer, input, { toolName: "designer_replace_part", kind: "designer_schematic_edit", before: board, circuit, commands: [command],
        notes: await notesFor(designer, board.pcb.designId, swaps),
        describe: (after, circuitAfter) => ({ replaced: [...swaps.values()].map((swap) => describeSwap(circuit, circuitAfter!, swap, names.get(swap.part.componentId)!)),
          ...describeMoves(board, after, board.pcb.placements.filter((item) => swaps.has(item.partId))) }) });
      const { errorCode, errorMessage } = (result.data ?? {}) as { errorCode?: string; errorMessage?: string };
      const nextStep = errorCode === "INVALID_PIN_MAP" ? "Say which pin takes over with pin_map, or remove that connection first."
        : errorCode === "INVALID_WIRE_PATH" ? "A pin of the new symbol would touch something of another net, or a wire has no way to it. Move the component to a free place in the schematic, then replace it." : "";
      return nextStep ? refusal(context, errorCode!, `${errorMessage} ${nextStep}`, result.data as Record<string, unknown>) : result;
    },
  });
}

export async function findComponent(library: LibrarySDK, wanted: string): Promise<LibraryComponent> {
  const byId = await library.resolveComponent(wanted);
  if (byId) return byId;
  const near = await library.searchComponents({ query: wanted, limit: 50 });
  const exact = near.filter((item) => item.name.toLowerCase() === wanted.trim().toLowerCase());
  if (exact.length === 1) return exact[0]!;
  const list = (items: LibraryComponent[]) => items.slice(0, 8).map((item) => `${item.name} (${item.id})`).join(", ");
  throw new BoardInputError(exact.length ? `Several components are named "${wanted}": ${list(exact)}. Give the id.`
    : `The library has no component "${wanted}".${near.length ? ` Did you mean: ${list(near)}?` : " Search with library_search_components, or make one with library_create_component."}`);
}

function describeSwap(before: SchematicModel, after: SchematicModel, { part, component, pinMap }: Swap, nameBefore: string): Record<string, unknown> {
  const is = after.part(part.id);
  const { matches } = matchPins(part.pins, is.pins, (pinId) => before.net(pinId), pinMap);
  const changes = part.pins.flatMap((was) => {
    const match = matches.get(was.id);
    if (!match || !before.net(was.id) || pinLabel(match.pin) === pinLabel(was)) return [];
    return [{ was: pinLabel(was), is: pinLabel(match.pin), net: after.net(match.pin.id), matched_by: match.by }];
  });
  const guessed = changes.filter((item) => item.matched_by === "number");
  const open = is.pins.filter((pin) => !after.net(pin.id)).map(pinLabel);
  return { ref: part.reference, component: component.name, component_before: nameBefore, value: is.value || null, footprint: is.footprint.name, footprint_before: part.footprint.name,
    pin_changes: changes.slice(0, MAX_PINS), ...(changes.length > MAX_PINS ? { more_pin_changes: changes.length - MAX_PINS } : {}),
    ...(guessed.length ? { check_pins: `Matched by number only, although the names differ: ${guessed.slice(0, 20).map((item) => `${item.was} is now ${item.is}`).join("; ")}.` } : {}),
    ...(open.length ? { open_pins: open.slice(0, MAX_PINS) } : {}) };
}

async function notesFor(designer: DesignerSDK, designId: string, swaps: Swaps): Promise<string[]> {
  const valued = [...swaps.values()].filter(({ part }) => part.value).map(({ part }) => `${part.reference} ${part.value}`);
  const lines = (await designer.getBomProjection(designId))?.rows ?? [];
  const typedIn = [...swaps.values()].flatMap(({ part, component }) => {
    const partNumber = lines.find((line) => line.refs.some((ref) => ref.partId === part.id))?.manufacturerPartNumber;
    const own = part.propertiesJson.manufacturerPartNumber ?? part.propertiesJson.mpn ?? null;
    return partNumber && partNumber !== own && partNumber !== component.manufacturerPartNumber ? [`${part.reference} ${partNumber}`] : [];
  });
  return [...(valued.length ? [`Values stay as they were: ${valued.slice(0, 20).join(", ")}. Change them if the new component has another one.`] : []),
    ...(typedIn.length ? [`The BOM has a part number typed in by hand, which stays and hides the one of the new component: ${typedIn.slice(0, 20).join(", ")}.`] : [])];
}
