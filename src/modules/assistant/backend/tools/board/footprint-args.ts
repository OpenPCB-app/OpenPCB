import type { AiJsonSchemaObject } from "agentkit/contracts";
import type { LibraryFootprintInput } from "../../../../../sdks/library";
import { BoardInputError } from "./board-model";

type PadsInput = Extract<LibraryFootprintInput, { kind: "pads" }>;
type PadInput = PadsInput["pads"][number];
type Pair = [number, number];
interface PadArg { number: string; at_mm: Pair; size_mm: Pair; shape?: PadInput["shape"]; rotation_deg?: number; drill_mm?: number | Pair; count?: number; step_mm?: Pair; number_step?: number }
interface HoleArg { at_mm: Pair; drill_mm: number | Pair; rotation_deg?: number }
export interface FootprintArg {
  existing?: string; package?: { family: string; size: string; density: "most" | "nominal" | "least" };
  name?: string; pads?: PadArg[]; holes?: HoleArg[]; body_mm?: Pair; silkscreen?: Pair[][];
}

const MAX_PADS = 2000;
/** From the centre to the edge of the largest board OpenPCB takes, 2000 mm; beyond it a unit is wrong. */
const MAX_REACH_MM = 1000;

const point = { type: "array", minItems: 2, maxItems: 2, items: { type: "number", minimum: -MAX_REACH_MM, maximum: MAX_REACH_MM } } satisfies AiJsonSchemaObject;
const size = { type: "array", minItems: 2, maxItems: 2, items: { type: "number", exclusiveMinimum: 0, maximum: MAX_REACH_MM } } satisfies AiJsonSchemaObject;
const drill = { type: ["number", "array"], exclusiveMinimum: 0, minItems: 2, maxItems: 2, items: { type: "number", exclusiveMinimum: 0 } } satisfies AiJsonSchemaObject;

/** How the tools explain the argument; the schema has only what this does not say. */
export const FOOTPRINT_HELP =
  "footprint is one of: {existing:\"SOIC-8_3.9x4.9mm_P1.27mm\"} for one that library_search_footprints finds; {name, pads:[...], body_mm} with the recommended land pattern of the datasheet; " +
  "{package:{family,size,density}} for a generated IPC-7351B one, which this version refuses for every family (chip, sot, soic, qfp, qfn) because the generator is not released. " +
  "A row of pads is one item: {number:\"1\", at_mm:[-2.7,1.905], size_mm:[1.5,0.6], count:4, step_mm:[0,-1.27]} makes 1 to 4. Coordinates: mm from the centre of the body, x right, y up, seen from the top. " +
  "Pads that the part joins inside, such as the shell legs of a connector or a tab, get one number and are one pin. " +
  "Silkscreen outline, mark at pin 1, courtyard and printed reference are drawn for you.";

export const FOOTPRINT_SCHEMA = { type: "object", additionalProperties: false, properties: {
  existing: { type: "string", description: "Exact name or id." },
  package: { type: "object", required: ["family", "size", "density"], additionalProperties: false, properties: {
    family: { type: "string" }, size: { type: "string", description: "E.g. SOIC-8." }, density: { type: "string", enum: ["most", "nominal", "least"] } } },
  name: { type: "string", description: "Of the new footprint, with pads." },
  body_mm: { ...size, description: "[width, height] of the body, centred on [0,0]; the outline follows it." },
  pads: { type: "array", minItems: 1, maxItems: 1000, items: { type: "object", required: ["number", "at_mm", "size_mm"], additionalProperties: false, properties: {
    number: { type: "string" }, at_mm: point, size_mm: { ...size, description: "[x, y] before rotation." },
    shape: { type: "string", enum: ["rect", "roundrect", "oval", "circle"], description: "Default rect." }, rotation_deg: { type: "number", description: "Counterclockwise." },
    drill_mm: { ...drill, description: "Plated hole; [x, y] is a slot, which turns with the pad." },
    count: { type: "integer", minimum: 2, maximum: 200, description: "Repeat with step_mm; the number counts up." }, step_mm: point, number_step: { type: "integer", description: "Default 1; 0 keeps the number." },
  } } },
  holes: { type: "array", maxItems: 100, description: "Non-plated holes, e.g. for locating pegs.", items: { type: "object", required: ["at_mm", "drill_mm"], additionalProperties: false, properties: {
    at_mm: point, drill_mm: { ...drill, description: "[x, y] is a slot." }, rotation_deg: { type: "number" } } } },
  silkscreen: { type: "array", maxItems: 100, description: "Your own lines [[[x,y],[x,y],...],...] in place of the outline, e.g. for a connector that reaches over the board edge. [] prints no outline.",
    items: { type: "array", minItems: 2, maxItems: 200, items: point } },
} } satisfies AiJsonSchemaObject;

export function footprintInput({ existing, package: preset, pads, ...drawing }: FootprintArg): LibraryFootprintInput {
  if ([existing, preset, pads].filter(Boolean).length !== 1) throw new BoardInputError("footprint takes exactly one of existing, package and pads.");
  const [stray] = Object.keys(drawing);
  if (!pads && stray) throw new BoardInputError(`${stray} goes with pads only: a footprint of the library or a generated one is taken as it is. Draw a changed one with pads, under another name.`);
  if (existing) return { kind: "existing", footprint: existing };
  if (preset) return { kind: "ipc7351b", ...preset };
  const { name, body_mm: body, holes, silkscreen } = drawing;
  if (!name?.trim()) throw new BoardInputError("Give the new footprint a name, e.g. {name:\"SOT-23-5\", pads:[...]}.");
  const all = pads!.flatMap(padRow);
  if (all.length > MAX_PADS) throw new BoardInputError(`${all.length} pads are more than the ${MAX_PADS} one footprint takes here.`);
  return { kind: "pads", name, pads: all, ...(body ? { bodyMm: { width: body[0], height: body[1] } } : {}),
    ...(holes?.length ? { holes: holes.map(({ at_mm: [x, y], drill_mm, rotation_deg: rotationDeg }) => {
      const [widthMm, heightMm] = typeof drill_mm === "number" ? [drill_mm, drill_mm] : drill_mm;
      return { centerMm: { x, y }, widthMm, heightMm, rotationDeg };
    }) } : {}),
    ...(silkscreen ? { silkscreen: silkscreen.map((line) => line.map(([x, y]) => ({ x, y }))) } : {}) };
}

function padRow(pad: PadArg): PadInput[] {
  const { number, count = 1, step_mm: step, number_step: numberStep = 1, at_mm: [x, y], size_mm: [widthMm, heightMm] } = pad;
  const [, prefix, first] = /^(.*?)(\d+)$/.exec(number.trim()) ?? [];
  if (!number.trim()) throw new BoardInputError(`The pad at [${x}, ${y}] has no number. Give a pad that belongs to no pin a name of its own, e.g. "MP"; a hole without copper goes into holes.`);
  if (count > 1 && !step) throw new BoardInputError(`Pad ${number} has count but no step_mm.`);
  if (count === 1 && (step || pad.number_step !== undefined)) throw new BoardInputError(`Pad ${number} has ${step ? "step_mm" : "number_step"} but no count.`);
  if (count > 1 && numberStep !== 0 && first === undefined) throw new BoardInputError(`Pad ${number} cannot be counted up: its number does not end in digits. number_step 0 gives every pad the same number.`);
  if (Number(first) + (count - 1) * numberStep < 0) throw new BoardInputError(`Pad ${number}, counted by ${numberStep} for ${count} pads, goes below 0.`);
  // Steps like 0.1 add up with rounding errors; a nanometre is the unit of the database.
  const at = (start: number, delta: number, index: number) => Math.round((start + delta * index) * 1e6) / 1e6;
  return Array.from({ length: count }, (_, index) => ({
    number: count > 1 && numberStep !== 0 ? `${prefix}${String(Number(first) + index * numberStep).padStart(first!.startsWith("0") ? first!.length : 0, "0")}` : number, shape: pad.shape ?? "rect", widthMm, heightMm,
    centerMm: { x: at(x, step?.[0] ?? 0, index), y: at(y, step?.[1] ?? 0, index) },
    ...(pad.rotation_deg ? { rotationDeg: pad.rotation_deg } : {}), ...drillOf(pad.drill_mm),
  }));
}

function drillOf(drill: number | Pair | undefined): Pick<PadInput, "drillDiameterMm" | "drillSlotMm"> {
  if (drill === undefined) return {};
  if (typeof drill === "number") return { drillDiameterMm: drill };
  const [widthMm, heightMm] = drill;
  return widthMm === heightMm ? { drillDiameterMm: widthMm } : { drillSlotMm: { widthMm, heightMm } };
}
