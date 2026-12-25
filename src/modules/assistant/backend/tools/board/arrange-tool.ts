import type { AiTool } from "agentkit/core";
import { DESIGNER_EDITOR_SESSIONS, type DesignerBatchableCommand, type DesignerLabel, type DesignerPlacedPart, type DesignerPrimitive } from "../../../../../sdks/designer";
import { SCHEMATIC_GRID_MM, SCHEMATIC_GRID_NM, snapPointNm } from "../../../../../shared/domain/editor-grid";
import { boardTool, CIRCUIT_EDIT_PROPERTIES, readBoard, readSchematic, runBoardEdit, type BoardToolDeps } from "./board-edit";
import { BoardInputError } from "./board-model";
import { assertSameCircuit, byReference, overlapReport, type SchematicModel } from "./schematic-model";

type Turn = 0 | 90 | 180 | 270;
interface Move { items: string[]; x_mm?: number; y_mm?: number; dx_mm?: number; dy_mm?: number; rotation_deg?: Turn; mirrored?: boolean }
interface Point { x: number; y: number }
interface Pose { at: Point; rotation: Turn; mirrored: boolean }

const MAX_LISTED = 60;
const LIMIT_MM = 5_000;
const MORE_ROOM = "Leave more room between the items, at least two grid steps between pins of different nets, or move fewer at a time.";

export function arrangeTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "schematic_arrange", effect: "write",
    description: "Move, turn and mirror components, ports and labels of the schematic drawing, many in one step, without changing the circuit. " +
      "Components by reference, ports and labels by id (designer_get_schematic_connectivity). To one position with x_mm and y_mm, or several items together by dx_mm and dy_mm: " +
      "{moves:[{items:[\"U1\"], x_mm:101.6, y_mm:50.8}, {items:[\"R1\",\"C1\"], dx_mm:25.4}]}. " +
      "Power, ground and net ports wired to a component come along and wires follow, so name only the components. " +
      `X increases to the right, Y upwards, in mm on a ${SCHEMATIC_GRID_MM} mm grid. ` +
      "All moves are judged together: where the new places would join or split nets, nothing is moved and the result names the pins. " +
      "The result lists what overlaps; look at the sheet with schematic_render. Connections are made with schematic_connect, the board is placed with pcb_place.",
    properties: {
      moves: { type: "array", minItems: 1, maxItems: 500, items: { type: "object", additionalProperties: false, required: ["items"], properties: {
        items: { type: "array", minItems: 1, maxItems: 500, items: { type: "string" } },
        x_mm: { type: "number", description: "New position of the origin, for one item. With y_mm." }, y_mm: { type: "number" },
        dx_mm: { type: "number", description: "Shift, for one or more items." }, dy_mm: { type: "number" },
        rotation_deg: { type: "number", enum: [0, 90, 180, 270], description: "Counterclockwise, absolute." },
        mirrored: { type: "boolean", description: "Left and right swapped, before the rotation. Components only." },
      } } },
      carry_ports: { type: "boolean", description: "Default true. false leaves ports where they are, with longer wires." },
    },
    required: ["moves"],
    common: CIRCUIT_EDIT_PROPERTIES,
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const circuit = await readSchematic(designer, board.pcb.designId);
      const plan = planMoves(circuit, args.moves as Move[], args.carry_ports !== false);
      if (plan.commands.length) {
        // The commit refuses only where two named nets meet. Here every change of the circuit is one too many.
        const tried = await designer.previewCommand(board.pcb.designId, { type: "batch_commands", commands: plan.commands.map((command) => ({ ...command, confirmMerge: true })) }, DESIGNER_EDITOR_SESSIONS.schematic);
        if (tried.result.ok && tried.schematic) assertSameCircuit(circuit, tried.schematic.nets, MORE_ROOM);
      }
      return runBoardEdit(deps, context, designer, input, { toolName: "schematic_arrange", kind: "designer_schematic_edit", before: board, circuit, leavesBoard: true,
        commands: plan.commands, notes: plan.notes, describe: (_board, after) => {
          const moved = plan.moved.map((id) => after!.itemRow(id)).sort((a, b) => byReference(String(a.item), String(b.item)));
          return { moved: moved.slice(0, MAX_LISTED), ...(moved.length > MAX_LISTED ? { more_moved: moved.length - MAX_LISTED } : {}),
            ...(plan.carried ? { ports_carried_along: plan.carried } : {}),
            ...overlapReport(circuit, after!) };
        } });
    },
  });
}

interface Plan { commands: DesignerBatchableCommand[]; moved: string[]; carried: number; notes: string[] }

type Item = { kind: "part"; part: DesignerPlacedPart } | { kind: "port"; port: DesignerPrimitive } | { kind: "label"; label: DesignerLabel };

function planMoves(circuit: SchematicModel, moves: readonly Move[], carriesPorts: boolean): Plan {
  const targets = new Map<string, { item: Item; from: Pose; to: Pose }>();
  let rounded = 0;
  for (const move of moves) {
    const places = (move.x_mm !== undefined ? 1 : 0) + (move.y_mm !== undefined ? 1 : 0);
    const shifts = move.dx_mm !== undefined || move.dy_mm !== undefined;
    const label = move.items.join(", ");
    if (places === 1) throw new BoardInputError(`${label}: x_mm and y_mm belong together.`);
    if (places && shifts) throw new BoardInputError(`${label}: give either x_mm and y_mm or dx_mm and dy_mm, not both.`);
    if (places && move.items.length > 1) throw new BoardInputError(`${label}: x_mm and y_mm are for one item. Shift several with dx_mm and dy_mm.`);
    if (!places && !shifts && move.rotation_deg === undefined && move.mirrored === undefined) throw new BoardInputError(`${label}: nothing to do. Give x_mm and y_mm, dx_mm or dy_mm, rotation_deg or mirrored.`);
    for (const name of move.items) {
      const item = circuit.item(name);
      const { id, pose: from } = poseOf(item);
      if (targets.has(id)) throw new BoardInputError(`${name} is in two moves. Give each item once.`);
      if (item.kind !== "part" && move.mirrored !== undefined) throw new BoardInputError(`${name}: only components can be mirrored.`);
      if (item.kind === "label" && move.rotation_deg !== undefined) throw new BoardInputError(`${name}: a label cannot be turned.`);
      const wanted = places ? { x: move.x_mm! * 1e6, y: move.y_mm! * 1e6 } : { x: from.at.x + (move.dx_mm ?? 0) * 1e6, y: from.at.y + (move.dy_mm ?? 0) * 1e6 };
      if (Math.max(Math.abs(wanted.x), Math.abs(wanted.y)) > LIMIT_MM * 1e6) throw new BoardInputError(`${name}: that is more than ${LIMIT_MM} mm from the origin of the sheet.`);
      const at = places || shifts ? snapPointNm(wanted, SCHEMATIC_GRID_NM) : from.at;
      if (Math.hypot(at.x - wanted.x, at.y - wanted.y) > 1_000) rounded += 1;
      targets.set(id, { item, from, to: { at, rotation: move.rotation_deg ?? from.rotation, mirrored: move.mirrored ?? from.mirrored } });
    }
  }
  const carried = carriesPorts ? portsAlong(circuit, targets) : [];
  for (const { port, to } of carried) targets.set(port.id, { item: { kind: "port", port }, from: poseOf({ kind: "port", port }).pose, to });

  // A run of moves is laid out as one: wires see the new places of all components. Turned ports keep their connection point.
  const moving: DesignerBatchableCommand[] = [];
  const turning: DesignerBatchableCommand[] = [];
  const moved: string[] = [];
  for (const [id, { item, from, to }] of targets) {
    const shifted = from.at.x !== to.at.x || from.at.y !== to.at.y;
    if (!shifted && from.rotation === to.rotation && from.mirrored === to.mirrored) continue;
    moved.push(id);
    if (item.kind === "label") moving.push({ type: "upsert_label", labelId: id, text: item.label.text, positionNm: to.at });
    if (item.kind === "part") {
      if (from.rotation !== to.rotation) moving.unshift({ type: "rotate_part", partId: id, rotationDeg: to.rotation });
      if (from.mirrored !== to.mirrored) moving.unshift({ type: "mirror_part", partId: id, mirrored: to.mirrored });
      if (shifted) moving.unshift({ type: "move_part", partId: id, positionNm: to.at });
    }
    if (item.kind === "port") {
      if (shifted) moving.unshift({ type: "move_primitive", primitiveId: id, positionNm: to.at });
      if (from.rotation !== to.rotation) turning.push({ type: "rotate_primitive", primitiveId: id, rotationDeg: to.rotation });
    }
  }
  return { commands: [...moving, ...turning], moved, carried: carried.length,
    notes: rounded ? [`${rounded} position(s) were rounded to the ${SCHEMATIC_GRID_MM} mm grid, where pins and wires meet.`] : [] };
}

const turn = (degrees: number): Turn => ((((Math.round(degrees / 90) % 4) + 4) % 4) * 90) as Turn;

function poseOf(item: Item): { id: string; pose: Pose } {
  if (item.kind === "part") return { id: item.part.id, pose: { at: item.part.positionNm, rotation: turn(item.part.rotationDeg), mirrored: item.part.mirrored === true } };
  if (item.kind === "port") return { id: item.port.id, pose: { at: item.port.positionNm, rotation: turn(item.port.rotationDeg), mirrored: false } };
  return { id: item.label.id, pose: { at: item.label.positionNm, rotation: 0, mirrored: false } };
}

function rotated({ x, y }: Point, by: Turn): Point {
  switch (by) {
    case 0: return { x, y };
    case 90: return { x: -y, y: x };
    case 180: return { x: -x, y: -y };
    case 270: return { x: y, y: -x };
  }
}

/** The ports that belong to a moved component: each keeps its place beside the pin it is wired to. */
function portsAlong(circuit: SchematicModel, targets: ReadonlyMap<string, { from: Pose; to: Pose }>): Array<{ port: DesignerPrimitive; to: Pose }> {
  const along: Array<{ port: DesignerPrimitive; to: Pose }> = [];
  for (const { port, partId } of circuit.portOwners()) {
    const owner = targets.get(partId);
    if (!owner || targets.has(port.id)) continue;
    const { from, to } = owner;
    const local = rotated({ x: port.positionNm.x - from.at.x, y: port.positionNm.y - from.at.y }, turn(-from.rotation));
    const flips = from.mirrored !== to.mirrored;
    const offset = rotated({ x: flips ? -local.x : local.x, y: local.y }, to.rotation);
    // Seen in the component's own frame, a mirrored port still points away from its pin: a net port lies along X, a power port along Y.
    const inPart = turn(port.rotationDeg - from.rotation);
    const facing = !flips ? inPart : port.kind === "net_portal" ? turn(180 - inPart) : turn(-inPart);
    along.push({ port, to: { at: { x: to.at.x + offset.x, y: to.at.y + offset.y }, rotation: turn(facing + to.rotation), mirrored: false } });
  }
  return along;
}
