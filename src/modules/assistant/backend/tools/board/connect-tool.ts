import type { AiTool } from "agentkit/core";
import { DESIGNER_EDITOR_SESSIONS, type DesignerBatchableCommand, type DesignerPin, type DesignerSDK, type DesignerSchematicProjection } from "../../../../../sdks/designer";
import { withWire } from "../../../../../shared/schematic-routing/port-place";
import { routeWireAvoidingNets } from "../../../../../shared/schematic-routing/wire-obstacles";
import { planNetConnect } from "../schematic-targeting";
import { boardTool, CIRCUIT_EDIT_PROPERTIES, explainRefusal, readBoard, readSchematic, runBoardEdit, type BoardToolDeps } from "./board-edit";
import { BoardInputError, mm, type BoardModel } from "./board-model";
import { byReference, overlapReport, SchematicModel } from "./schematic-model";

interface NetRequest { net: string; pins: string[] }
interface WireRequest { from: string; to: string }

const MAX_PROBLEMS = 20;
const MAX_LISTED_PINS = 40;
const MAX_NAME = 64;

export function connectTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "schematic_connect", effect: "write",
    description: "Connect pins in the schematic: a whole circuit in one call and one undo step. " +
      "{nets:[{net:\"SDA\", pins:[\"U1.9\",\"U2.SDA\",\"R3.1\"]}, {net:\"GND\", pins:[\"U1.GND\",\"C1.2\"]}]} puts a port with the name of the net beside each pin " +
      "(a ground symbol for GND, a supply symbol for +3V3, VBUS and the like); ports with one name are one net. " +
      "{wires:[{from:\"R1.2\", to:\"D1.1\"}]} draws a line instead, for pins close to each other. " +
      "Pins by number or name; a name that several pins of a component carry, such as U1.GND, means all of them. " +
      "disconnect takes pins off their nets first, so that {disconnect:[\"R1.2\"], nets:[{net:\"+5V\", pins:[\"R1.2\"]}]} moves a pin; removing wires can need the user's approval. " +
      "All or nothing: every problem is listed at once and nothing is drawn. The result lists the nets with all their pins and what the electrical check found.",
    properties: {
      nets: { type: "array", maxItems: 400, items: { type: "object", additionalProperties: false, required: ["net", "pins"], properties: {
        net: { type: "string", minLength: 1, maxLength: MAX_NAME }, pins: { type: "array", minItems: 1, maxItems: 500, items: { type: "string" } },
      } } },
      wires: { type: "array", maxItems: 400, items: { type: "object", additionalProperties: false, required: ["from", "to"], properties: { from: { type: "string" }, to: { type: "string" } } } },
      disconnect: { type: "array", maxItems: 200, items: { type: "string" }, description: "Pins to take off their nets before the rest. What else is on those nets stays connected." },
      arrange: { type: "boolean", description: "Lay out the whole sheet anew afterwards. Default: only when nothing was connected before; later the components stay where they are." },
    },
    common: CIRCUIT_EDIT_PROPERTIES,
    async execute(context, args, designer, input) {
      const nets = (args.nets ?? []) as NetRequest[];
      const wires = (args.wires ?? []) as WireRequest[];
      const names = (args.disconnect ?? []) as string[];
      if (!nets.length && !wires.length && !names.length) throw new BoardInputError("Nothing to do. Give nets, wires or disconnect.");
      const board = await readBoard(designer, args);
      const circuit = await readSchematic(designer, board.pcb.designId);
      const swap = !wires.length && !args.arrange && names.length === 2
        ? await portSwap(designer, board, circuit, names, nets) : null;
      if (swap) {
        return runBoardEdit(deps, context, designer, input, {
          toolName: "schematic_connect", kind: "designer_schematic_edit", before: board, circuit,
          commands: swap.commands, askedPins: new Set(swap.pins.map((pin) => circuit.pinName(pin.id))),
          describe: (after, schematic) => ({ nets: netRows(after, schematic!, swap.pins), ...overlapReport(circuit, schematic!) }),
        });
      }
      const taken = names.length ? await planDisconnect(designer, board, circuit, names) : { commands: [], circuit, pins: [] };
      const plan = planConnections(taken.circuit, nets, wires);
      const commands: DesignerBatchableCommand[] = [...taken.commands, ...plan.commands];
      const arrange = commands.length > 0 && (args.arrange === true || (args.arrange !== false && circuit.connections().size === 0));
      if (arrange) commands.push({ type: "auto_arrange_schematic" });
      const { traces, vias, zones } = board.pcb;
      const asked = new Set([...plan.pins, ...taken.pins].map((pin) => circuit.pinName(pin.id)));
      return runBoardEdit(deps, context, designer, input, { toolName: "schematic_connect", kind: "designer_schematic_edit", before: board, circuit, commands, notes: plan.notes,
        askedPins: asked, leavesBoard: traces.length + vias.length + zones.length === 0,
        describe: (after, schematic) => ({
          nets: netRows(after, schematic!, plan.pins),
          ...(taken.pins.length ? { disconnected: taken.pins.map((pin) => circuit.pinName(pin.id)) } : {}),
          ...(arrange ? { arranged: sheetSize(schematic!) } : {}),
          ...overlapReport(circuit, schematic!),
        }) });
    },
  });
}

function netRows(board: BoardModel, circuit: SchematicModel, pins: readonly DesignerPin[]): Array<Record<string, unknown>> {
  const wanted = new Set(pins.map((pin) => pin.id));
  return circuit.schematic.nets.filter((net) => net.pinIds.some((id) => wanted.has(id))).sort((a, b) => byReference(a.name, b.name)).map((net) => {
    const all = net.pinIds.map((id) => circuit.pinName(id)).sort(byReference);
    return { net: net.name, class: board.netClass(net.id).name, pins: all.slice(0, MAX_LISTED_PINS), ...(all.length > MAX_LISTED_PINS ? { more_pins: all.length - MAX_LISTED_PINS } : {}) };
  });
}

function sheetSize(circuit: SchematicModel): Record<string, unknown> {
  const { parts, primitives } = circuit.schematic;
  const points = [...parts.flatMap((part) => part.pins.map((pin) => pin.worldPositionNm)), ...primitives.map((item) => item.positionNm)];
  const span = (values: number[]) => mm((Math.max(...values) - Math.min(...values)) / 1e6);
  return { components: parts.length, sheet_mm: [span(points.map((at) => at.x)), span(points.map((at) => at.y))] };
}

function planConnections(circuit: SchematicModel, nets: readonly NetRequest[], wires: readonly WireRequest[]) {
  const commands: DesignerBatchableCommand[] = [];
  const problems: string[] = [];
  const notes: string[] = [];
  const pins: DesignerPin[] = [];
  const attempt = <T>(find: () => T): T | null => {
    try { return find(); } catch (error) {
      if (!(error instanceof BoardInputError)) throw error;
      problems.push(error.message);
      return null;
    }
  };
  let scene = circuit.schematic;
  const netOf = (pin: DesignerPin) => scene.nets.find((net) => net.pinIds.includes(pin.id));

  // Lines first: ports find room around them, but not the other way round.
  for (const wire of wires) {
    const from = attempt(() => circuit.pin(wire.from));
    const to = attempt(() => circuit.pin(wire.to));
    if (!from || !to) continue;
    const label = `${circuit.pinName(from.id)} to ${circuit.pinName(to.id)}`;
    if (from.id === to.id) { problems.push(`${label}: both ends are the same pin.`); continue; }
    pins.push(from, to);
    const [a, b] = [netOf(from), netOf(to)];
    if (a && a === b) { notes.push(`${label}: on one net already.`); continue; }
    if (a && b && !a.autoNamed && !b.autoNamed) { problems.push(`${label}: would short ${a.name} and ${b.name}.`); continue; }
    const route = routeWireAvoidingNets(scene, { source: from.worldPositionNm, target: to.worldPositionNm, sourcePinId: from.id, targetPinId: to.id });
    if (route.joinsForeignNet) { problems.push(`${label}: every way runs over a pin or port of another net. Give both a net name instead, or move them with schematic_arrange.`); continue; }
    commands.push({ type: "create_wire", sourcePinId: from.id, targetPinId: to.id, ...(route.clean ? { pointsNm: route.points } : {}) });
    scene = withWire(scene, from.id, to.id, route.points);
  }

  const wantedNet = new Map<string, string>();
  for (const { net, pins: names } of nets) {
    const name = net.trim();
    if (!name || /\p{Cc}/u.test(name)) { problems.push("A net name is empty or has a line break in it."); continue; }
    for (const pin of names.flatMap((given) => attempt(() => circuit.pins(given)) ?? [])) {
      const other = wantedNet.get(pin.id);
      if (other !== undefined && other !== name.toLowerCase()) problems.push(`${circuit.pinName(pin.id)} is in two nets of this call: ${other} and ${name}.`);
      if (other !== undefined) continue;
      wantedNet.set(pin.id, name.toLowerCase());
      pins.push(pin);
      const now = netOf(pin);
      if (now && !now.autoNamed && now.name.toLowerCase() === name.toLowerCase()) continue;
      const planned = planNetConnect(scene, pin.id, name);
      if (!planned.ok) { problems.push(planned.error); continue; }
      const { primitiveCommand, leadNm, after } = planned.plan;
      commands.push({ ...primitiveCommand, lead: { pinId: pin.id, pointsNm: leadNm } });
      scene = after;
    }
    const spelled = scene.nets.find((item) => !item.autoNamed && item.name.toLowerCase() === name.toLowerCase())?.name;
    if (spelled && spelled !== name) notes.push(`${name} is the net ${spelled}: upper and lower case do not make two nets.`);
  }
  if (problems.length) {
    const shown = [...new Set(problems)];
    throw new BoardInputError(`${shown.length} problem(s): ${shown.slice(0, MAX_PROBLEMS).join(" ")}${shown.length > MAX_PROBLEMS ? ` … and ${shown.length - MAX_PROBLEMS} more.` : ""}`);
  }
  return { commands, notes, pins };
}

/** Two dedicated signal portals can exchange names without deleting any
 * wires. Leave power, shared leads and partial disconnects to normal review. */
async function portSwap(designer: DesignerSDK, board: BoardModel, circuit: SchematicModel, names: string[], nets: NetRequest[]) {
  if (nets.length !== 2 || nets.some((net) => net.pins.length !== 1)) return null;
  const pins = names.flatMap((name) => circuit.pins(name));
  if (pins.length !== 2 || pins[0]!.id === pins[1]!.id) return null;
  const commands: DesignerBatchableCommand[] = [];
  const { wires, primitives, parts } = circuit.schematic;
  const expected = new Map<string, string>();
  for (const [i, pin] of pins.entries()) {
    const target = circuit.net(pins[1 - i]!.id);
    const requested = nets.find((net) => net.pins[0] === names[i]);
    if (!target || target === circuit.net(pin.id) || requested?.net !== target) return null;
    const leads = wires.filter((wire) => wire.sourcePinId === pin.id || wire.targetPinId === pin.id);
    if (leads.length !== 1) return null;
    const lead = leads[0]!;
    const other = lead.sourcePinId === pin.id ? lead.targetPinId : lead.sourcePinId;
    const port = primitives.find((item) => `primitive:${item.id}` === other);
    if (port?.kind !== "net_portal" || hasOtherContact(circuit.schematic, port.id, new Set([lead.id]))) return null;
    // Each rename on its own would join two nets. Only dispatch the
    // atomic pair after verifying every pin in the preview below.
    commands.push({ type: "update_primitive_text", primitiveId: port.id, text: target, confirmMerge: true });
    expected.set(pin.id, target);
  }
  const preview = await designer.previewCommand(board.pcb.designId, { type: "batch_commands", commands }, DESIGNER_EDITOR_SESSIONS.schematic);
  if (!preview.result.ok || !preview.schematic || preview.schematic.revision < circuit.schematic.revision) return null;
  const after = new SchematicModel(preview.schematic);
  for (const part of parts) {
    for (const pin of part.pins) {
      if (after.net(pin.id) !== (expected.get(pin.id) ?? circuit.net(pin.id))) return null;
    }
  }
  return { pins, commands };
}

/** Takes pins off their nets. What was connected only by way of such a pin is wired together again. */
async function planDisconnect(designer: DesignerSDK, board: BoardModel, circuit: SchematicModel, names: readonly string[]) {
  const { schematic } = circuit;
  const pins = [...new Map(names.flatMap((name) => circuit.pins(name)).map((pin) => [pin.id, pin])).values()];
  const leaving = new Set(pins.map((pin) => pin.id));
  const gone = new Set<string>();
  const deleting: DesignerBatchableCommand[] = [];
  const rejoining: DesignerBatchableCommand[] = [];
  const wired = (a: string, b: string) => schematic.wires.some((wire) => !gone.has(wire.id) && [wire.sourcePinId, wire.targetPinId].every((id) => id === a || id === b));
  for (const pin of pins) {
    if (circuit.net(pin.id) === null) throw new BoardInputError(`${circuit.pinName(pin.id)} is not connected to anything.`);
    const own = schematic.wires.filter((wire) => !gone.has(wire.id) && (wire.sourcePinId === pin.id || wire.targetPinId === pin.id));
    for (const wire of own) { gone.add(wire.id); deleting.push({ type: "delete_entity", entityKind: "wire", entityId: wire.id }); }
    const others = own.map((wire) => (wire.sourcePinId === pin.id ? wire.targetPinId : wire.sourcePinId)).filter((id) => !leaving.has(id));
    for (const [index, other] of others.entries()) if (index && !wired(others[index - 1]!, other)) rejoining.push({ type: "create_wire", sourcePinId: others[index - 1]!, targetPinId: other });
    for (const port of schematic.primitives) {
      if (port.kind === "junction" || gone.has(port.id)) continue;
      const isOnPin = port.positionNm.x === pin.worldPositionNm.x && port.positionNm.y === pin.worldPositionNm.y;
      const isLeftOver = others.length < 2 && others.includes(`primitive:${port.id}`) && !hasOtherContact(schematic, port.id, gone);
      if (!isOnPin && !isLeftOver) continue;
      gone.add(port.id);
      deleting.push({ type: "delete_entity", entityKind: "primitive", entityId: port.id });
    }
  }
  const commands = [...deleting, ...rejoining];
  const tried = await designer.previewCommand(board.pcb.designId, { type: "batch_commands", commands }, DESIGNER_EDITOR_SESSIONS.schematic);
  if (!tried.result.ok) throw new BoardInputError(explainRefusal(board, tried.result).message);
  const after = new SchematicModel(tried.schematic!);
  const stuck = pins.filter((pin) => after.net(pin.id) !== null).map((pin) => circuit.pinName(pin.id));
  if (stuck.length) throw new BoardInputError(`${stuck.join(", ")} would still be connected, because the pin touches a wire, a label or another pin. Move the component first with schematic_arrange.`);
  return { commands, circuit: after, pins };
}

function hasOtherContact({ wires }: DesignerSchematicProjection, portId: string, gone: ReadonlySet<string>): boolean {
  return wires.some((wire) => !gone.has(wire.id) && (wire.sourcePinId === `primitive:${portId}` || wire.targetPinId === `primitive:${portId}`));
}
