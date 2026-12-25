import type { AiTool } from "agentkit/core";
import type { BomProjection, DesignerBatchableCommand, DesignerPlacedPart } from "../../../../../sdks/designer";
import { partFieldPatch } from "../part-fields";
import { boardTool, CIRCUIT_EDIT_PROPERTIES, readBoard, readSchematic, runBoardEdit, withProblems, type BoardToolDeps } from "./board-edit";
import { BoardInputError } from "./board-model";
import type { SchematicModel } from "./schematic-model";

type Fields = Record<string, unknown>;
interface Item extends Fields { refs: string[]; reference?: string; value?: string; other?: Fields }

const MAX_TEXT = 500;
const MAX_ROWS = 100;
/** Fields that a user can also type in the BOM view, where the entry outranks the schematic. */
const BOM_FIELDS = ["manufacturer", "manufacturerPartNumber", "lcscPartNumber", "supplier", "unitPrice", "currency", "dnp", "notes"] as const;
/** The argument for each stored field, as results name them. */
const ARGUMENT: Record<string, string> = { manufacturerPartNumber: "mpn", lcscPartNumber: "lcsc", unitPrice: "unit_price", excludeFromBom: "excluded_from_bom", excludeFromPosition: "excluded_from_position_file" };

const text = (description: string) => ({ type: "string" as const, maxLength: MAX_TEXT, description });

export function editPartsTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "designer_edit_parts", effect: "write",
    description: "Change the data of components: value, reference designator, part numbers and everything else in the bill of materials, e.g. " +
      "{parts:[{refs:[\"R1\",\"R2\"], value:\"10k 1%\", manufacturer:\"Yageo\", mpn:\"RC0402FR-0710KL\", lcsc:\"C60490\"}, {refs:[\"J3\"], dnp:true}]}. " +
      "Only the fields you give change; an empty text clears one. References may be swapped in one call. The whole call is one undo step. " +
      "For another package use designer_set_footprint, for another component designer_replace_part, for nets schematic_connect.",
    properties: { parts: { type: "array", minItems: 1, maxItems: 300, items: { type: "object", additionalProperties: false, required: ["refs"], properties: {
      refs: { type: "array", minItems: 1, maxItems: 300, items: { type: "string" }, description: "Components that get the same change." },
      reference: { type: "string", maxLength: 32, description: "New reference designator, for a single component." },
      value: text("e.g. 10k 1%, 100nF 25V X7R"), manufacturer: text("Maker of the part."), mpn: text("Manufacturer part number."), lcsc: text("LCSC/JLCPCB part number, e.g. C25744."),
      supplier: text("Where to buy it."), unit_price: { type: "number", minimum: 0 }, currency: text("For unit_price, e.g. USD."),
      dnp: { type: "boolean", description: "Do not populate: stays on the board, is left out of assembly." },
      in_bom: { type: "boolean", description: "false for things nobody buys, such as test points." }, in_position_file: { type: "boolean", description: "false for things no machine places." },
      description: text("What the part is."), notes: text("Note for whoever builds the board."),
      other: { type: "object", description: "Any further properties by name, as text. An empty text removes one." },
    } } } },
    required: ["parts"],
    common: CIRCUIT_EDIT_PROPERTIES,
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const { designId } = board.pcb;
      const [circuit, bom] = [await readSchematic(designer, designId), await designer.getBomProjection(designId)];
      const { commands, changed } = planEdits(circuit, args.parts as Item[]);
      const result = await runBoardEdit(deps, context, designer, input, { toolName: "designer_edit_parts", kind: "designer_schematic_edit", before: board, circuit, commands, leavesBoard: true,
        describe: (_after, schematic) => {
          const now = new Map(schematic!.schematic.parts.map((part) => [part.id, part]));
          return { parts: [...changed].slice(0, MAX_ROWS).map(([part, fields]) => partRow(part, now.get(part.id)!, fields)),
            ...(changed.size > MAX_ROWS ? { more_parts: changed.size - MAX_ROWS } : {}) };
        } });
      return result.ok ? withProblems(result, [...changed].flatMap(([part, fields]) => overruled(bom, part, fields))) : result;
    },
  });
}

/** The commands, and for every component that changes the names of the properties that do. */
function planEdits(circuit: SchematicModel, items: readonly Item[]): { commands: DesignerBatchableCommand[]; changed: Map<DesignerPlacedPart, string[]> } {
  const wanted = new Map<DesignerPlacedPart, { reference?: string; value?: string; patch: Fields }>();
  const problems: string[] = [];
  for (const { refs, reference, value, other, in_bom, in_position_file, ...known } of items) {
    if (reference !== undefined && refs.length > 1) problems.push(`${refs.join(", ")}: one reference cannot name ${refs.length} components.`);
    if (reference !== undefined && !/^\S+$/.test(reference.trim())) problems.push(`"${reference}" is no reference designator: write it like R12, without spaces.`);
    const patch = partFieldPatch({ ...other, ...known, ...(in_bom === undefined ? {} : { excludeFromBom: !in_bom }), ...(in_position_file === undefined ? {} : { excludeFromPosition: !in_position_file }) });
    for (const ref of refs) {
      try {
        const part = circuit.part(ref);
        if (wanted.has(part)) problems.push(`${part.reference} is in the list twice.`);
        else wanted.set(part, { reference: refs.length > 1 ? undefined : reference?.trim(), value: value?.trim(), patch });
      } catch (error) {
        if (!(error instanceof BoardInputError)) throw error;
        problems.push(error.message);
      }
    }
  }
  const holders = new Map(circuit.schematic.parts.map((part) => [part.reference.toLowerCase(), part]));
  const renamed = [...wanted].filter(([part, { reference }]) => reference && reference !== part.reference);
  const targets = new Map<string, string>();
  for (const [part, { reference }] of renamed) {
    const key = reference!.toLowerCase();
    const holder = holders.get(key);
    if (targets.has(key)) problems.push(`${part.reference} and ${targets.get(key)} cannot both become ${reference}.`);
    else if (holder && holder !== part && !renamed.some(([other]) => other === holder)) problems.push(`${part.reference} cannot become ${reference}: that is ${describe(holder)}. Give that one another reference in the same call.`);
    targets.set(key, part.reference);
  }
  if (problems.length) throw new BoardInputError(problems.slice(0, 20).join(" "));

  // A reference that is still in use when its new owner comes first is freed under a name nobody types.
  const inTheWay = renamed.filter(([part]) => targets.has(part.reference.toLowerCase()) && targets.get(part.reference.toLowerCase()) !== part.reference);
  const commands: DesignerBatchableCommand[] = inTheWay.map(([part], index) => ({ type: "update_part_properties", partId: part.id, reference: `~${index}~${part.reference}` }));
  const changed = new Map<DesignerPlacedPart, string[]>();
  for (const [part, { reference, value, patch }] of wanted) {
    const own = Object.fromEntries(Object.entries(patch).filter(([key, next]) => (part.propertiesJson[key] ?? null) !== (next ?? null)));
    const change = { ...(reference && reference !== part.reference ? { reference } : {}), ...(value !== undefined && value !== part.value ? { value } : {}), ...(Object.keys(own).length ? { propertiesPatch: own } : {}) };
    if (!Object.keys(change).length) continue;
    commands.push({ type: "update_part_properties", partId: part.id, ...change });
    changed.set(part, Object.keys(own));
  }
  return { commands, changed };
}

const describe = (part: DesignerPlacedPart) => `${part.symbol.name}${part.value ? ` ${part.value}` : ""}`;

function partRow(before: DesignerPlacedPart, after: DesignerPlacedPart, fields: readonly string[]): Fields {
  return { ref: after.reference, ...(before.reference === after.reference ? {} : { ref_before: before.reference }),
    value: after.value, ...(before.value === after.value ? {} : { value_before: before.value }),
    ...Object.fromEntries(fields.map((key) => [ARGUMENT[key] ?? key, after.propertiesJson[key] ?? null])) };
}

/** An entry typed in the BOM view outranks the schematic, so there the change does not show. */
function overruled(bom: BomProjection | null, part: DesignerPlacedPart, fields: readonly string[]): string[] {
  const line = bom?.rows.find((row) => row.refs.some((ref) => ref.partId === part.id));
  const own = line?.refs.find((ref) => ref.partId === part.id);
  if (!line || !own) return [];
  const listed: Fields = { ...line, ...own.differs, dnp: own.dnp };
  const { mpn, lcsc, jlc, ...stored } = part.propertiesJson;
  const known: Fields = { ...stored, manufacturerPartNumber: stored.manufacturerPartNumber || mpn, lcscPartNumber: stored.lcscPartNumber || lcsc || jlc, dnp: stored.dnp === true };
  const kept = BOM_FIELDS.filter((key) => fields.includes(key) && (listed[key] || null) !== (known[key] || null));
  return kept.length ? [`${part.reference} keeps ${kept.map((key) => `${ARGUMENT[key] ?? key} ${JSON.stringify(listed[key])}`).join(" and ")} in the BOM, because the user typed that in the BOM view and it outranks the schematic. Only the user can change it there.`] : [];
}
