import type { DesignerCommand } from "../../../../../sdks/designer";
import { listed, type BoardModel } from "./board-model";
import { byReference, type SchematicModel } from "./schematic-model";

const MAX_SUBJECTS = 12;
const MAX_TEXT = 40;

/** What an id in a stored command stands for. Later models add what the earlier ones do not know. */
export function namesOf(...models: ReadonlyArray<{ board: BoardModel; circuit: SchematicModel }>): Map<string, string> {
  const names = new Map<string, string>();
  const add = (id: string, name: string) => { if (!names.has(id)) names.set(id, name); };
  for (const { board, circuit } of models) {
    const { pcb } = board;
    const net = (netId: string | null) => board.netName(netId) ?? "no net";
    const { parts, labels, primitives } = circuit.schematic;
    for (const part of parts) { add(part.id, part.reference); for (const pin of part.pins) add(pin.id, circuit.itemName(pin.id)); }
    for (const item of [...labels, ...primitives]) add(item.id, circuit.itemName(item.id));
    for (const item of pcb.placements) add(item.id, item.reference);
    for (const [id, name] of Object.entries(pcb.netNames)) add(id, name);
    for (const item of [...pcb.traces, ...pcb.vias]) add(item.id, net(item.netId));
    for (const item of pcb.zones) add(item.id, `${net(item.netId)} on ${item.layer}`);
    for (const item of pcb.overlayTexts) add(item.id, JSON.stringify(item.text));
  }
  return names;
}

/** Stored commands in one line: how many of which kind, which parts and nets they are about, and the values they set. */
export function describeCommands(commands: readonly DesignerCommand[], names: ReadonlyMap<string, string>): string {
  const kinds = new Map<string, { count: number; subjects: Set<string>; values: Set<string> }>();
  for (const command of commands.flatMap((item) => item.type === "batch_commands" ? item.commands : [item])) {
    const kind = kinds.get(command.type) ?? { count: 0, subjects: new Set<string>(), values: new Set<string>() };
    kind.count += 1;
    collect(command, (id) => { const name = names.get(id); if (name) kind.subjects.add(name); });
    kind.values.add(valuesOf(command, names));
    kinds.set(command.type, kind);
  }
  return [...kinds].map(([type, { count, subjects, values }]) => {
    // Different values for each item would only repeat the edit; what counts is then said by `changed`.
    const [same] = values.size === 1 ? values : [""];
    return `${count > 1 ? `${count} ` : ""}${type}${subjects.size ? ` of ${listed([...subjects].sort(byReference), MAX_SUBJECTS).join(", ")}` : ""}${same ? `: ${same}` : ""}`;
  }).join("; ");
}

function collect(node: unknown, visit: (text: string) => void): void {
  if (typeof node === "string") visit(node);
  else if (Array.isArray(node)) for (const item of node) collect(item, visit);
  else if (node && typeof node === "object") for (const item of Object.values(node)) collect(item, visit);
}

function valuesOf(command: DesignerCommand, names: ReadonlyMap<string, string>): string {
  const { type: _type, legality: _legality, propertiesJson, ...rest } = command as unknown as Record<string, unknown>;
  return Object.entries({ ...rest, ...(propertiesJson as Record<string, unknown> | undefined) }).flatMap(([key, value]) => {
    if (/Ids?$/.test(key) || value === undefined || (typeof value === "string" && names.has(value))) return [];
    const name = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    if (value === null || typeof value !== "object") return [`${name} ${typeof value === "string" && value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : String(value)}`];
    const { x, y } = value as { x?: unknown; y?: unknown };
    if (typeof x === "number" && typeof y === "number") return [`${name.replace(/_nm$/, "_mm")} [${[x, y].map((part) => key.endsWith("Nm") ? part / 1e6 : part).join(", ")}]`];
    return Array.isArray(value) ? [] : [name];
  }).join(", ");
}
