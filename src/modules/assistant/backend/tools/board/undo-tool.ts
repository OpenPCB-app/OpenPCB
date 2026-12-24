import type { AiTool } from "agentkit/core";
import { DESIGNER_EDITOR_SESSIONS, type DesignerHistoryStep, type PcbPlacedPart } from "../../../../../sdks/designer";
import { connectionDelta } from "./board-checks";
import { boardTool, changedIds, DESIGN_ID, readBoard, readSchematic, refusal, success, type BoardToolDeps } from "./board-edit";
import { BoardInputError, listed, xy, type BoardModel } from "./board-model";
import { drawingRow, freePadRow, holeRow, keepoutRow, textRow, zoneRow } from "./board-read";
import { boardChanges } from "./board-setup-tool";
import { changedCopper, changedItems, changedParts, MAX_ROWS, present } from "./changed-items";
import { describeCommands, namesOf } from "./command-text";
import { movedNets, ruleChanges } from "./rules-tool";
import { byReference, circuitDelta, SchematicModel } from "./schematic-model";

type Fields = Record<string, unknown>;
type Editor = keyof typeof DESIGNER_EDITOR_SESSIONS;
/** The history entries of one tool call, or of one action of the user; the last one made comes first. */
type Step = DesignerHistoryStep[];

const MAX_STEPS = 50;
const MAX_LISTED_REFS = 40;

export function undoTool(deps: Pick<BoardToolDeps, "context" | "readOnly">): AiTool {
  return boardTool(deps, {
    name: "designer_undo", effect: "write",
    description: "Undo or redo the last edits of a design, in the PCB editor or in the schematic editor; each keeps its own history. One tool call that edited the design is one step, however many items it had. " +
      "Use it to take back your own edit when the result is not what you wanted, e.g. {editor:\"pcb\", steps:2}. To remove one particular item, delete that item instead. " +
      "A step the user made is refused, and nothing is undone, unless include_user_steps is true: set it only when the user asked for that. " +
      "dry_run lists the steps without taking them: what each did, to which parts and nets, and the values it set. The result of the undo gives every value before and after. Undone steps can be redone until the next edit in that editor.",
    properties: {
      editor: { type: "string", enum: ["pcb", "schematic"], description: "pcb_ tools edit the PCB; every other design edit belongs to the schematic." },
      steps: { type: "integer", minimum: 1, maximum: MAX_STEPS, description: "Default 1." },
      redo: { type: "boolean", description: "Take undone steps again instead." },
      include_user_steps: { type: "boolean", description: "Also steps the user made in OpenPCB." },
      expected_revision: { type: "integer", minimum: 0, description: "The design_revision you saw last. Makes a retry safe: refused when the design has changed since." },
    },
    required: ["editor"],
    common: { ...DESIGN_ID, dry_run: { type: "boolean", description: "Only list the steps that would be taken." } },
    async execute(context, args, designer) {
      const editor = args.editor as Editor;
      const direction = args.redo ? "redo" : "undo";
      const wanted = (args.steps as number | undefined) ?? 1;
      const before = await readBoard(designer, args);
      const { designId } = before.pcb;
      const circuit = await readSchematic(designer, designId);
      const session = DESIGNER_EDITOR_SESSIONS[editor];
      let { revision } = before.pcb;
      if (args.expected_revision !== undefined && args.expected_revision !== revision) {
        throw new BoardInputError(`The design is at revision ${revision}, not ${args.expected_revision as number}: it changed, or this call was already carried out.`);
      }
      const names = namesOf({ board: before, circuit });
      const available = stepsOf((await designer.peekHistory(designId, session))[direction]);
      const chosen = available.slice(0, wanted);
      if (chosen.length < wanted) {
        throw new BoardInputError(available.length ? `The ${editor} editor has ${available.length} step(s) to ${direction}, not ${wanted}.`
          : `The ${editor} editor has nothing to ${direction}. The other editor keeps its own history.`);
      }
      const foreign = args.include_user_steps ? -1 : chosen.findIndex((step) => !isAgentStep(step));
      if (foreign >= 0) {
        throw new BoardInputError(`Step ${foreign + 1} back is the user's own (${stepRow(chosen[foreign]!, names).did}). ` +
          (foreign ? `The ${foreign} before it can be taken alone. ` : "") + `Ask the user first; then pass include_user_steps: true.`);
      }
      if (args.dry_run) {
        return success(context, `Dry run: would ${direction} ${wanted} step(s). Nothing was changed.`,
          { status: "dry_run", editor, design_revision: revision, steps: chosen.map((step) => stepRow(step, names)) });
      }
      const taken: Array<{ step: Step; revision_after: number }> = [];
      for (const step of chosen) {
        for (const [index] of step.entries()) {
          const result = await designer[direction](designId, session, revision);
          if (!result.ok) {
            return refusal(context, result.code, `The design changed meanwhile; ${taken.length} of ${wanted} step(s) were taken${index ? ", and a part of the next" : ""}. Read it before you go on.`,
              { status: "stopped", editor, design_revision: revision, steps: taken.map(({ step, ...rest }) => ({ ...stepRow(step, names), ...rest })) });
          }
          revision = result.revision;
        }
        taken.push({ step, revision_after: revision });
      }
      const after = await readBoard(designer, { designId });
      const circuitAfter = await readSchematic(designer, designId);
      const allNames = namesOf({ board: before, circuit }, { board: after, circuit: circuitAfter });
      const left = await designer.peekHistory(designId, session);
      const [undo, redo] = [stepsOf(left.undo), stepsOf(left.redo)];
      return success(context, `${direction}: ${taken.length} step(s) of the ${editor} editor.`, {
        status: direction === "undo" ? "undone" : "redone", editor, design_revision: revision, steps: taken.map(({ step, ...rest }) => ({ ...stepRow(step, allNames), ...rest })),
        changed: { ...changedIds(before, after), ...changedPlacements(before, after), ...changedCopper(before, after), ...changedFeatures(before, after), ...changedSettings(before, after),
          ...changedParts(circuit, circuitAfter), ...circuitDelta(renamed(circuit, circuitAfter), circuitAfter) },
        connections: connectionDelta(before, after),
        left: { undo: undo.length, redo: redo.length, ...(undo[0] ? { next_undo: stepRow(undo[0], allNames) } : {}) },
        not_checked: "Design rules and the electrical check: call designer_run_drc or designer_run_erc when you need them.",
      });
    },
  });
}

/** Commands of agents carry the id of their proposal; the editors use plain ids. */
const isAgentStep = ([entry]: Step): boolean => entry!.commandId.startsWith("native:");

/** Some tools store several commands for one call; their ids differ in the index at the end only. */
function stepsOf(history: readonly DesignerHistoryStep[]): Step[] {
  const steps: Step[] = [];
  let last = "";
  for (const entry of history) {
    const call = isAgentStep([entry]) ? entry.commandId.replace(/:\d+$/, "") : entry.commandId;
    if (call === last) steps.at(-1)!.push(entry);
    else steps.push([entry]);
    last = call;
  }
  return steps;
}

function stepRow(step: Step, names: ReadonlyMap<string, string>): Fields {
  return { did: describeCommands(step.map((entry) => entry.command), names), made_by: isAgentStep(step) ? "agent" : "user", made_revision: Math.max(...step.map((entry) => entry.revision)) };
}

/** The circuit under the names its parts have in `after`, so that a new name does not read as another part. */
function renamed(before: SchematicModel, after: SchematicModel): SchematicModel {
  const names = new Map(after.schematic.parts.map((part) => [part.id, part.reference]));
  return new SchematicModel({ ...before.schematic, parts: before.schematic.parts.map((part) => ({ ...part, reference: names.get(part.id) ?? part.reference })) });
}

function changedSettings(before: BoardModel, after: BoardModel): Fields {
  const changes = new Map([...boardChanges(before, after), ...ruleChanges(before, after)].map((change) => [change.what, change]));
  return { ...(changes.size ? { settings: listed([...changes.values()], MAX_ROWS) } : {}), ...movedNets(before, after) };
}

function changedPlacements(before: BoardModel, after: BoardModel): Fields {
  const was = new Map(before.pcb.placements.map((item) => [item.id, item]));
  const differing = (name: string, facts: (item: PcbPlacedPart) => unknown[]): Fields => {
    const refs = after.pcb.placements.filter((item) => was.has(item.id) && JSON.stringify(facts(was.get(item.id)!)) !== JSON.stringify(facts(item))).map((item) => item.reference).sort(byReference);
    return refs.length ? { [name]: refs.slice(0, MAX_LISTED_REFS), ...(refs.length > MAX_LISTED_REFS ? { [`more_${name}`]: refs.length - MAX_LISTED_REFS } : {}) } : {};
  };
  return { ...differing("components_moved", (item) => [item.positionMm, item.rotationDeg, item.layer]), ...differing("footprints_changed", (item) => [item.footprint.footprintId, item.footprint.sourceHash]) };
}

/** Everything that lies on the board and is no part and no copper track, with the values before and after. */
function changedFeatures(before: BoardModel, after: BoardModel): Fields {
  const label = (items: ReadonlyArray<{ id: string }>) => ({ ids: listed(items.map(({ id }) => id), MAX_ROWS) });
  const model = (side: "was" | "is") => side === "was" ? before : after;
  return present({
    changed_zones: changedItems(before.pcb.zones, after.pcb.zones, (item, side) => zoneRow(model(side), item), label), changed_keepouts: changedItems(before.pcb.keepouts, after.pcb.keepouts, keepoutRow, label),
    changed_holes: changedItems(before.pcb.freeHoles, after.pcb.freeHoles, holeRow, label), changed_pads: changedItems(before.pcb.freePads, after.pcb.freePads, (item, side) => freePadRow(model(side), item), label),
    changed_texts: changedItems(before.pcb.overlayTexts, after.pcb.overlayTexts, textRow, label), changed_drawings: changedItems(before.pcb.overlayShapes, after.pcb.overlayShapes, drawingRow, label),
    names_changed: changedItems(before.pcb.placements, after.pcb.placements, ({ referenceText: text }) => ({ printed_name: text ? { ...(text.hidden ? { hidden: true } : {}), ...(text.atMm ? { offset_mm: xy(text.atMm) } : {}), ...(text.rotationDeg === undefined ? {} : { rotation_deg: text.rotationDeg }) } : "as in the footprint" }),
      (items) => ({ refs: items.map((item) => item.reference).sort(byReference) })),
  });
}
