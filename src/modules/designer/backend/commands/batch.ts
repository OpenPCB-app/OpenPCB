/**
 * `batch_commands` (T-096): one user action over a selection — delete, rotate,
 * align, group move — as ONE command, so it is one revision and one undo entry
 * (the dispatcher diffs the state before and after the whole command) and all
 * or nothing.
 *
 * Handlers return error RESULTS rather than throwing, so a failure late in the
 * batch would otherwise commit the earlier steps with it. The steps therefore
 * run inside a SAVEPOINT: the first failing step aborts it and its result
 * becomes the batch's, with nothing persisted. The dispatcher's own
 * transaction then records that result in the command log as usual.
 */

import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type {
  DesignerBatchableCommand,
  DesignerBatchCommandsCommand,
  DesignerCommand,
  DesignerDispatchResult,
  DesignerSchematicProjection,
} from "../../../../sdks";
import { DESIGNER_BATCH_MAX_COMMANDS } from "../../../../sdks/designer";
import type { PcbRowsBefore } from "../command-executor";
import {
  ensurePcbBoardSettings,
  loadPcbFreeHoles,
  loadPcbFreePads,
  loadPcbKeepouts,
  loadPcbPlacements,
  loadPcbTraces,
  loadPcbVias,
  loadPcbZones,
} from "../pcb/pcb-store";
import { loadSchematicProjection } from "../projection-read";
import { okResult } from "../results";

type DbClient = BetterSQLite3Database<Record<string, unknown>>;

const NOT_BATCHABLE: ReadonlySet<string> = new Set([
  "batch_commands",
  "place_part",
  "pcb_set_view_state",
  "pcb_apply_autolayout_candidate",
  // These need freshly resolved library detail the batch executor does not carry.
  "refresh_part_footprint",
  "replace_part",
  "pcb_rebind_net_references",
]);

/** The ONE list of what a batch may carry — the HTTP parser and the executor. */
export function isBatchableCommandType(type: string): boolean {
  return !NOT_BATCHABLE.has(type);
}

/**
 * Whether the command writes PCB rows, i.e. whether the dispatcher must
 * snapshot them for the undo patch and hand the gate its rows.
 */
export function commandTouchesPcb(command: DesignerCommand): boolean {
  if (command.type === "batch_commands") {
    return command.commands.some((step) => step.type.startsWith("pcb_"));
  }
  return command.type.startsWith("pcb_");
}

/**
 * Steps whose copper the commit gate judges against the rows as they are now.
 * No other step reads them, and loading a dense board once per deleted track
 * is what made a large rip-up slow.
 */
const GATED_STEPS: ReadonlySet<string> = new Set<DesignerCommand["type"]>([
  "pcb_add_trace",
  "pcb_add_via",
  "pcb_add_trace_via",
  "pcb_add_manual_via",
  "pcb_commit_route",
]);

/** Whether a step can change what the schematic projection derives from. */
function touchesSchematic(step: DesignerBatchableCommand): boolean {
  return !step.type.startsWith("pcb_");
}

/**
 * Whether a step reads the schematic projection. Where it does not, the nets are
 * not derived anew before it: that is what makes wiring up a whole circuit, or
 * deleting a large selection, fast.
 */
function readsSchematic(step: DesignerBatchableCommand): boolean {
  switch (step.type) {
    case "delete_entity":
    case "place_gnd_port":
    case "place_pwr_port":
    case "place_net_portal":
      return false;
    case "create_wire":
      return !step.pointsNm?.length;
    default:
      return true;
  }
}

const VIEW_ONLY: ReadonlySet<string> = new Set([
  "pcb_set_view_state",
  "pcb_set_active_layer",
  "pcb_set_visible_layers",
]);

/** Whether the command changes only what the board view shows. */
export function isViewOnlyCommand(command: DesignerCommand): boolean {
  if (command.type === "batch_commands") {
    return command.commands.every(isViewOnlyCommand);
  }
  return VIEW_ONLY.has(command.type);
}

export type BatchStepExecutor = (step: {
  tx: DbClient;
  command: DesignerBatchableCommand;
  projection: DesignerSchematicProjection;
  pcbBefore?: PcbRowsBefore;
}) => DesignerDispatchResult;

/** Commands that only change where something is, or which way it faces. */
export type PlacementCommand = Extract<
  DesignerBatchableCommand,
  { type: "move_part" | "rotate_part" | "mirror_part" | "move_primitive" }
>;

export function isPlacementCommand(
  command: DesignerCommand,
): command is PlacementCommand {
  return (
    command.type === "move_part" ||
    command.type === "rotate_part" ||
    command.type === "mirror_part" ||
    command.type === "move_primitive"
  );
}

/** Commands that change tracks or vias that are on the board. */
export type CopperEditCommand = Extract<
  DesignerBatchableCommand,
  {
    type:
      | "pcb_update_trace"
      | "pcb_update_trace_geometry"
      | "pcb_update_via"
      | "pcb_move_copper";
  }
>;

export function isCopperEditCommand(
  command: DesignerCommand,
): command is CopperEditCommand {
  return (
    command.type === "pcb_update_trace" ||
    command.type === "pcb_update_trace_geometry" ||
    command.type === "pcb_update_via" ||
    command.type === "pcb_move_copper"
  );
}

/** Executes a run of placement commands as one step (see the executor). */
export type BatchPlacementExecutor = (group: {
  tx: DbClient;
  projection: DesignerSchematicProjection;
  commands: readonly PlacementCommand[];
}) => DesignerDispatchResult;

/** Executes a run of copper edits as one step (see the executor). */
export type BatchCopperEditExecutor = (group: {
  tx: DbClient;
  projection: DesignerSchematicProjection;
  commands: readonly [CopperEditCommand, ...CopperEditCommand[]];
  pcbBefore: PcbRowsBefore;
}) => DesignerDispatchResult;

type BatchStep =
  | { kind: "single"; command: DesignerBatchableCommand }
  | { kind: "placements"; commands: PlacementCommand[] }
  | { kind: "copper"; commands: [CopperEditCommand, ...CopperEditCommand[]] };

/**
 * The batch's steps in order, with neighbouring placement commands taken
 * together: a dragged selection is one move, not one move per part. So are
 * neighbouring copper edits that ask for the same verdict: they are judged
 * once, in the state they leave behind.
 */
function groupSteps(commands: readonly DesignerBatchableCommand[]): BatchStep[] {
  const steps: BatchStep[] = [];
  for (const command of commands) {
    const last = steps.at(-1);
    if (isPlacementCommand(command)) {
      if (last?.kind === "placements") last.commands.push(command);
      else steps.push({ kind: "placements", commands: [command] });
    } else if (isCopperEditCommand(command)) {
      if (
        last?.kind === "copper" &&
        last.commands[0].legality === command.legality
      )
        last.commands.push(command);
      else steps.push({ kind: "copper", commands: [command] });
    } else steps.push({ kind: "single", command });
  }
  return steps;
}

class BatchAborted extends Error {
  constructor(readonly result: DesignerDispatchResult) {
    super("batch_commands aborted by a failing step");
  }
}

/** The rows the copper gate judges a pcb step against — as they are NOW. */
function loadPcbRows(
  tx: DbClient,
  designId: string,
  timestamp: string,
): PcbRowsBefore {
  return {
    board: ensurePcbBoardSettings(tx, designId, timestamp),
    placements: loadPcbPlacements(tx, designId),
    traces: loadPcbTraces(tx, designId),
    vias: loadPcbVias(tx, designId),
    freeHoles: loadPcbFreeHoles(tx, designId),
    freePads: loadPcbFreePads(tx, designId),
    zones: loadPcbZones(tx, designId).zones,
    keepouts: loadPcbKeepouts(tx, designId),
  };
}

function schematicEntityIds(
  projection: DesignerSchematicProjection,
): Set<string> {
  return new Set([
    ...projection.parts.map((part) => part.id),
    ...projection.wires.map((wire) => wire.id),
    ...projection.labels.map((label) => label.id),
    ...projection.primitives.map((primitive) => primitive.id),
  ]);
}

/**
 * Deleting a part or a port deletes its attached wires; a selection that also
 * named one of those wires must not fail on it. Only an entity that EXISTED
 * when the batch began qualifies — a genuinely unknown id still fails.
 */
function isAlreadyDeleted(
  step: DesignerBatchableCommand,
  result: DesignerDispatchResult,
  initialIds: ReadonlySet<string>,
): boolean {
  return (
    step.type === "delete_entity" &&
    !result.ok &&
    result.code === "ENTITY_NOT_FOUND" &&
    initialIds.has(step.entityId)
  );
}

function assertBatchable(command: DesignerBatchCommandsCommand): void {
  // The HTTP parser refuses all of these with a 400; reaching here means an
  // in-process caller bypassed it. Throwing aborts the dispatch transaction.
  if (command.commands.length > DESIGNER_BATCH_MAX_COMMANDS) {
    throw new Error(
      `batch_commands carries more than ${DESIGNER_BATCH_MAX_COMMANDS} commands`,
    );
  }
  const refused = command.commands.find(
    (step) => !isBatchableCommandType(step.type),
  );
  if (refused) {
    throw new Error(`batch_commands cannot carry '${refused.type}'`);
  }
}

export function executeBatchCommands(params: {
  tx: DbClient;
  designId: string;
  revision: number;
  timestamp: string;
  command: DesignerBatchCommandsCommand;
  projection: DesignerSchematicProjection;
  executeStep: BatchStepExecutor;
  executePlacements: BatchPlacementExecutor;
  executeCopperEdits: BatchCopperEditExecutor;
  /** Called once, after the last step, when the batch deleted anything. */
  afterDeletes: (tx: DbClient) => void;
}): DesignerDispatchResult {
  const { designId, revision, timestamp, command } = params;
  assertBatchable(command);
  const initialIds = schematicEntityIds(params.projection);
  try {
    return params.tx.transaction((savepointRaw) => {
      const tx = savepointRaw as DbClient;
      let projection = params.projection;
      let stale = false;
      let applied = 0;
      let legality: { refused: number; warnings: number } | undefined;
      const count = (result: DesignerDispatchResult): void => {
        if (!result.ok) throw new BatchAborted(result);
        applied += 1;
        if (!result.legality) return;
        legality = {
          refused: (legality?.refused ?? 0) + result.legality.refused,
          warnings: (legality?.warnings ?? 0) + result.legality.warnings,
        };
      };
      for (const step of groupSteps(command.commands)) {
        if (stale && (step.kind !== "single" || readsSchematic(step.command))) {
          projection = loadSchematicProjection(tx, designId) ?? projection;
          stale = false;
        }
        if (step.kind === "placements") {
          count(
            params.executePlacements({ tx, projection, commands: step.commands }),
          );
          stale = true;
          continue;
        }
        if (step.kind === "copper") {
          count(
            params.executeCopperEdits({
              tx,
              projection,
              commands: step.commands,
              pcbBefore: loadPcbRows(tx, designId, timestamp),
            }),
          );
          continue;
        }
        const result = params.executeStep({
          tx,
          command: step.command,
          projection,
          ...(GATED_STEPS.has(step.command.type)
            ? { pcbBefore: loadPcbRows(tx, designId, timestamp) }
            : {}),
        });
        if (isAlreadyDeleted(step.command, result, initialIds)) continue;
        count(result);
        stale ||= touchesSchematic(step.command);
      }
      if (command.commands.some((step) => step.type === "delete_entity"))
        params.afterDeletes(tx);
      // Every step bumped the head from the SAME base revision, so the batch
      // is exactly one revision — or none, when every step was a no-op.
      return okResult(applied > 0 ? revision + 1 : revision, null, legality);
    });
  } catch (error) {
    if (error instanceof BatchAborted) return error.result;
    throw error;
  }
}
