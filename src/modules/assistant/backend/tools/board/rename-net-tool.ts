import type { AiTool } from "agentkit/core";
import { GND_NAMES } from "../../../../../sdks/designer/ground-net";
import type { DesignerBatchableCommand, DesignerDerivedNet } from "../../../../../sdks/designer";
import { boardTool, CIRCUIT_EDIT_PROPERTIES, readBoard, readSchematic, runBoardEdit, type BoardToolDeps } from "./board-edit";
import { BoardInputError, type BoardModel } from "./board-model";
import type { SchematicModel } from "./schematic-model";

interface Rename { net: string; name: string }

const MAX_NAME = 64;

export function renameNetTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "designer_rename_nets", effect: "write",
    description: "Give nets another name everywhere at once: every label, power port and net port that carries the name, e.g. {nets:[{net:\"TIMING\", name:\"RC_NODE\"}]}. " +
      "The circuit, the tracks and the net class assigned to the net stay as they are. A net that has only an automatic name (Net_7) gets a label. " +
      "A name that another net has already is refused, because it would join the two; to connect nets use schematic_connect. " +
      "GND symbols always say GND, so that net keeps its name. The result says which class each net is in, because names such as VCC, +5V or GND choose a class by themselves.",
    properties: { nets: { type: "array", minItems: 1, maxItems: 200, items: { type: "object", additionalProperties: false, required: ["net", "name"], properties: {
      net: { type: "string", description: "Name now." }, name: { type: "string", minLength: 1, maxLength: MAX_NAME, description: "New name." },
    } } } },
    required: ["nets"],
    common: CIRCUIT_EDIT_PROPERTIES,
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const circuit = await readSchematic(designer, board.pcb.designId);
      const { commands, renamed, notes } = planRenames(circuit, args.nets as Rename[]);
      return runBoardEdit(deps, context, designer, input, { toolName: "designer_rename_nets", kind: "designer_schematic_edit", before: board, circuit, commands, notes,
        describe: (after, schematic) => ({ nets: renamed.map(({ net, name }) => {
          const now = schematic!.netNamed(name);
          const [was, is] = [classOf(board, net.id), classOf(after, now.id)];
          return { net: now.name, net_before: net.name, pins: now.pinIds.length, class: is, ...(was === is ? {} : { class_before: was }) };
        }) }) });
    },
  });
}

const classOf = (board: BoardModel, netId: string) => board.netClass(netId).name;
const keyOf = (name: string) => name.trim().toLowerCase();

function planRenames(circuit: SchematicModel, wanted: readonly Rename[]) {
  const { labels, primitives } = circuit.schematic;
  const commands: DesignerBatchableCommand[] = [];
  const renamed: Array<{ net: DesignerDerivedNet; name: string }> = [];
  const notes: string[] = [];
  for (const { net: old, name: given } of wanted) {
    const net = circuit.netNamed(old);
    const name = given.trim();
    if (!name || /\p{Cc}/u.test(name)) throw new BoardInputError(`${old}: the new name is empty or has a line break in it.`);
    if (renamed.some((item) => item.net === net)) throw new BoardInputError(`${old} is in the list twice.`);
    if (net.name === name) { notes.push(`${name} has that name already.`); continue; }
    const ownPorts = primitives.filter((item) => net.primitiveIds.includes(item.id));
    if (ownPorts.some((item) => item.kind === "gnd")) throw new BoardInputError(`${old} has ground symbols on it, which always say GND. For another ground, connect its pins to a net with that name instead (schematic_connect).`);
    if (GND_NAMES.test(name)) notes.push(`${name} is now taken for ground.`);
    const before = commands.length;
    for (const label of labels) if (net.labelIds.includes(label.id)) commands.push({ type: "upsert_label", labelId: label.id, text: name, positionNm: label.positionNm });
    for (const port of ownPorts) if (port.kind === "pwr" || port.kind === "net_portal") commands.push({ type: "update_primitive_text", primitiveId: port.id, text: name });
    if (commands.length === before) commands.push({ type: "upsert_label", text: name, positionNm: circuit.labelPlace(net) });
    renamed.push({ net, name });
  }
  const leaving = new Set(renamed.map(({ net }) => net));
  const names = new Map(circuit.schematic.nets.filter((net) => !leaving.has(net)).map((net) => [keyOf(net.name), net.name]));
  for (const { net, name } of renamed) {
    const taken = names.get(keyOf(name));
    if (taken) throw new BoardInputError(`${net.name} cannot be called ${name}: there is a net ${taken} already, and one name means one net.`);
    names.set(keyOf(name), name);
  }
  return { commands, renamed, notes };
}
