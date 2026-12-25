import type { AiJsonSchemaObject } from "agentkit/contracts";
import type { AiTool } from "agentkit/core";
import type { DesignerBatchableCommand, DesignerPin, DesignerPinElectricalIntent } from "../../../../../sdks/designer";
import { boardTool, CIRCUIT_EDIT_PROPERTIES, readBoard, readSchematic, runBoardEdit, type BoardToolDeps } from "./board-edit";
import { BoardInputError } from "./board-model";
import type { SchematicModel } from "./schematic-model";

const INTENTS = { no_connect: "no_connect", power_source: "power_source", clear: null } as const satisfies Record<string, DesignerPinElectricalIntent | null>;
type Marks = { [Key in keyof typeof INTENTS]?: string[] };

const PINS: AiJsonSchemaObject = { type: "array", minItems: 1, maxItems: 1000, items: { type: "string" } };

export function pinIntentTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "designer_set_pin_intent", effect: "write",
    description: "Mark component pins as intentionally not connected (no-connect, NC, the X mark on a pin), or as the place where a supply enters the board (power source), and take such marks away. " +
      "Many pins in one step, by \"U1.7\" or \"U1.NC\", e.g. {no_connect:[\"U1.7\",\"U1.8\"], power_source:[\"J1.1\"]}. " +
      "Use it to answer electrical check (ERC) findings: an open input you mean to leave open is a no-connect; a net with power inputs but no power output needs one power_source, " +
      "on the connector or battery pin that supplies it. The check does not follow a supply through a transistor, inductor, ferrite bead or fuse: behind one of these, mark its pin on the net it feeds. Mark only what the datasheet or the circuit says; a mark hides the finding, it does not fix a missing wire. " +
      "To connect a pin instead, use schematic_connect. The result lists the findings that went away and any new ones.",
    properties: {
      no_connect: { ...PINS, description: "Pins left open on purpose. A pin that is on a net is refused." },
      power_source: { ...PINS, description: "Pins that bring in a supply from outside, also ground." },
      clear: { ...PINS, description: "Pins to take the mark off." },
    },
    common: CIRCUIT_EDIT_PROPERTIES,
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const circuit = await readSchematic(designer, board.pcb.designId);
      const { commands, pinIds, notes } = planIntents(circuit, args as Marks);
      return runBoardEdit(deps, context, designer, input, { toolName: "designer_set_pin_intent", kind: "designer_schematic_edit", before: board, circuit, leavesBoard: true,
        commands, notes, describe: (_board, after) => ({ pins: pinIds.map((id) => {
          const pin = after!.pin(id);
          return { pin: after!.pinName(id), name: pin.name, type: pin.electricalType, intent: pin.electricalIntent ?? null };
        }) }) });
    },
  });
}

function planIntents(circuit: SchematicModel, marks: Marks): { commands: DesignerBatchableCommand[]; pinIds: string[]; notes: string[] } {
  const wanted = new Map<string, { pin: DesignerPin; intent: DesignerPinElectricalIntent | null }>();
  for (const [key, intent] of Object.entries(INTENTS)) {
    for (const name of marks[key as keyof Marks] ?? []) {
      const pin = circuit.pin(name);
      const label = circuit.pinName(pin.id);
      if (wanted.has(pin.id) && wanted.get(pin.id)!.intent !== intent) throw new BoardInputError(`${label} is in two lists. A pin carries one mark.`);
      const net = circuit.net(pin.id);
      if (intent === "no_connect" && net) {
        throw new BoardInputError(`${label} is connected to ${net}, so it cannot be a no-connect. Delete that connection first, or leave ${label} out.`);
      }
      if (intent === "power_source" && pin.electricalType === "no_connect") {
        throw new BoardInputError(`${label} (${pin.name}) is a no-connect pin of the component itself, so it cannot bring in a supply.`);
      }
      wanted.set(pin.id, { pin, intent });
    }
  }
  if (!wanted.size) throw new BoardInputError("Give pins in no_connect, power_source or clear.");
  const changes = [...wanted.values()].filter(({ pin, intent }) => (pin.electricalIntent ?? null) !== intent);
  const same = wanted.size - changes.length;
  return { pinIds: changes.map(({ pin }) => pin.id), notes: same ? [`${same} pin(s) had that mark already.`] : [],
    commands: changes.map(({ pin, intent }) => ({ type: "set_pin_electrical_intent", pinId: pin.id, intent })) };
}
