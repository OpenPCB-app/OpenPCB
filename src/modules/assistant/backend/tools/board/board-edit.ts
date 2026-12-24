import type { AiJsonSchemaObject, AiToolResult } from "agentkit/contracts";
import type { AiTool, AiToolExecutionContext } from "agentkit/core";
import type { CoreBackendModuleContext } from "../../../../../core/contracts/modules/backend-module";
import { MODULE_SDK_TOKENS } from "../../../../../sdks";
import { DESIGNER_EDITOR_SESSIONS, type DesignerBatchableCommand, type DesignerCommand, type DesignerDispatchResult,
  type DesignerOperationReceipt, type DesignerPcbProjection, type DesignerSDK, type DrcReport, type DrcViolation } from "../../../../../sdks/designer";
import type { LibrarySDK } from "../../../../../sdks/library";
import { editorOf, type EditorEditKind } from "../../agentkit/native-identity";
import { findNativeDuplicate, nativeScope, nativeToolFailure, stageNativeProposal, type NativeStageDeps } from "../../agentkit/native-stage";
import { isValidActionId } from "../action-id";
import { checkBoard, checksAreQuick, connectionDelta, drcDelta, newErrors, violationRow } from "./board-checks";
import { BoardInputError, BoardModel, listed } from "./board-model";
import { circuitDelta, ercDelta, SchematicModel } from "./schematic-model";

export interface BoardToolDeps extends NativeStageDeps { context: CoreBackendModuleContext }

type Fields = Record<string, unknown>;
type Properties = NonNullable<AiJsonSchemaObject["properties"]>;

export const DESIGN_ID: Properties = {
  designId: { type: "string", description: "Target design. Omit it to use the pinned or focused design." },
};
/** Every board edit takes these; `boardTool` adds them. */
const EDIT_PROPERTIES: Properties = {
  ...DESIGN_ID,
  dry_run: { type: "boolean", description: "Try it: returns the same result and checks, stores nothing." },
  skip_drc: { type: "boolean", description: "Leave the design rule check out of the result. Use it for a series of edits, then call designer_run_drc." },
  action_id: { type: "string", description: "Makes a retry safe: <verb>_<key>, e.g. route_USB_1. The same key with the same arguments changes nothing twice." },
};
/** The same for an edit that no design rule looks at. */
export const { skip_drc: _skipDrc, ...CIRCUIT_EDIT_PROPERTIES } = EDIT_PROPERTIES;

export function designerOf(context: CoreBackendModuleContext): DesignerSDK {
  const designer = context.sdk.get<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
  if (!designer) throw new BoardInputError("The designer module is not available.");
  return designer;
}

export function libraryOf(context: CoreBackendModuleContext): LibrarySDK {
  const library = context.sdk.get<LibrarySDK>(MODULE_SDK_TOKENS.LIBRARY);
  if (!library) throw new BoardInputError("The library module is not available.");
  return library;
}

export async function readBoard(designer: DesignerSDK, args: Fields): Promise<BoardModel> {
  const designId = typeof args.designId === "string" ? args.designId : "";
  const pcb = designId ? await designer.getPcbProjection(designId) : null;
  if (!pcb) throw new BoardInputError(designId ? `Design '${designId}' not found.` : "No design selected. Call designer_list_designs and pass designId.");
  return boardOf(designer, pcb);
}

async function boardOf(designer: DesignerSDK, pcb: DesignerPcbProjection): Promise<BoardModel> {
  return new BoardModel(pcb, await designer.getCourtyardBoxes(pcb));
}

export async function readSchematic(designer: DesignerSDK, designId: string): Promise<SchematicModel> {
  const schematic = await designer.getSchematicProjection(designId);
  if (!schematic) throw new BoardInputError(`Design '${designId}' not found.`);
  return new SchematicModel(schematic);
}

export function success(context: AiToolExecutionContext, summary: string, data: Fields, extra: Partial<AiToolResult> = {}): AiToolResult {
  return { ok: true, data, modelData: data, summary, sources: [], warnings: [], truncated: false, limits: context.limits, ...extra };
}

const MAX_PROBLEMS = 12;

/** An edit that was accepted and still did not give what was meant: the first line of the answer says so. */
export function withProblems(result: AiToolResult, problems: readonly string[]): AiToolResult {
  if (!problems.length || !result.ok) return result;
  const shown = problems.length > MAX_PROBLEMS ? [...problems.slice(0, MAX_PROBLEMS), `… ${problems.length - MAX_PROBLEMS} more of these.`] : problems;
  return { ...result, summary: `${result.summary} ${problems[0]}`, warnings: [...result.warnings, ...shown] };
}

export function refusal(context: AiToolExecutionContext, errorCode: string, errorMessage: string, data: Fields = {}): AiToolResult {
  const model = { ...data, errorCode, errorMessage };
  return { ok: false, data: model, modelData: model, summary: errorMessage, sources: [], warnings: [], truncated: false, limits: context.limits };
}

export interface BoardToolSpec {
  name: string;
  description: string;
  effect: "read" | "write";
  properties: Properties;
  required?: string[];
  /** Arguments shared with other tools, where the usual ones do not fit. */
  common?: Properties;
  /** The tool itself says which place is too far from the board. */
  checksPlaces?: true;
  execute(context: AiToolExecutionContext, args: Fields, designer: DesignerSDK, input: unknown): Promise<AiToolResult>;
}

/**
 * No board is this large: PCBWay's page of capabilities lists 600 × 1200 mm (read through a web search on 2026-12-24,
 * the page itself was not opened). A longer distance is a slip of units, such as micrometres or nanometres.
 */
const MAX_LENGTH_MM = 2_000;

/** Every number under one of these names and every number of a point list is a length. */
function checkLengths(value: unknown, lengths: RegExp, name = ""): void {
  if (Array.isArray(value)) for (const item of value) typeof item === "number" ? checkLength(item, name) : checkLengths(item, lengths, name);
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) typeof item === "number" ? lengths.test(key) && checkLength(item, key) : checkLengths(item, lengths, key);
}

function checkLength(value: number, name: string): void {
  if (Math.abs(value) > MAX_LENGTH_MM) throw new BoardInputError(`${name} has the value ${value}, but no board is larger than ${MAX_LENGTH_MM} mm. Give lengths in millimetres.`);
}

/** Wraps a board tool: common arguments, and one shape for arguments that do not fit the board. */
export function boardTool(deps: Pick<BoardToolDeps, "context"> & Partial<BoardToolDeps>, spec: BoardToolSpec): AiTool {
  const common = spec.common ?? (spec.effect === "write" ? EDIT_PROPERTIES : DESIGN_ID);
  return {
    definition: { name: spec.name, version: "1", effect: spec.effect, capability: `designer.${spec.effect}.pcb`, description: spec.description,
      inputSchema: { type: "object", properties: { ...spec.properties, ...common }, ...(spec.required ? { required: spec.required } : {}), additionalProperties: false } },
    async execute(context, input) {
      context.signal?.throwIfAborted();
      if (spec.effect === "write" && deps.readOnly) return nativeToolFailure("READ_ONLY: native writes are disabled.", context);
      const args = input && typeof input === "object" ? input as Fields : {};
      const earlier = spec.effect === "write" ? await appliedBefore(deps, context, spec.name, args, input) : null;
      if (earlier) return earlier;
      try {
        checkLengths(args, spec.checksPlaces ? /(?<!^d?[xy])_mm$/ : /_mm$/);
        return await spec.execute(context, args, designerOf(deps.context), input);
      } catch (error) {
        if (error instanceof BoardInputError) return refusal(context, "invalid_arguments", spec.effect === "write" ? `${error.message} Nothing was changed.` : error.message);
        throw error;
      }
    },
  };
}

/**
 * The answer to a call that is sent again with its action_id. It comes before the work, because the
 * board has changed since: most of the call would no longer fit it, or be done a second time.
 */
async function appliedBefore(deps: Partial<BoardToolDeps>, context: AiToolExecutionContext, toolName: string, args: Fields, input: unknown): Promise<AiToolResult | null> {
  const { store, proposals, actorScope } = deps;
  if (!store || !proposals || !actorScope || !context.chatId || typeof args.designId !== "string" || typeof args.action_id !== "string") return null;
  const known = await findNativeDuplicate({ store, proposals, actorScope }, context, toolName, input, nativeScope(actorScope, args.designId, context.chatId), args.action_id.trim());
  return known?.ok ? known : null;
}

export interface BoardEdit {
  toolName: string;
  kind?: EditorEditKind;
  before: BoardModel;
  /** One command may be of any kind; several become one batch. */
  commands: DesignerBatchableCommand[] | [DesignerCommand];
  /** For the summary: what the edit achieved, and first of all what it did not. As a function, it sees the result; `drc` is null when nothing was checked. */
  summary?: string | ((after: BoardModel, drc: DrcReport | null) => string);
  /**
   * For steps that the commit gate does not judge: the edit is refused when it breaks a rule the board
   * kept before. The text says what to do then. Open connections do not count; the result lists them.
   */
  refuseNewErrors?: string;
  /** Things worth knowing that left nothing of the request out. */
  notes?: string[];
  /** Tool-specific facts after the edit; the schematic comes with `circuit`. */
  describe?: (after: BoardModel, circuit: SchematicModel | null) => Fields;
  /** The schematic before the edit. With it, the result also says which pins changed net and what the electrical check found. */
  circuit?: SchematicModel;
  /** Pins that `describe` accounts for, so they are left out of the list of pins that changed net. */
  askedPins?: ReadonlySet<string>;
  /** No pad, net or copper changes, so connections and design rules are left out of the result. */
  leavesBoard?: boolean;
}

const MAX_LISTED_IDS = 60;
/** The ids of a few new tracks save a read; those of a whole net are looked up by its name when they are needed. */
const MAX_COPPER_IDS = 10;
const COLLECTIONS = { tracks: "traces", vias: "vias", zones: "zones", keepouts: "keepouts", holes: "freeHoles", pads: "freePads",
  texts: "overlayTexts", drawings: "overlayShapes" } as const;

function countByNet(board: BoardModel, items: ReadonlyArray<{ netId: string | null }>): Record<string, number> {
  const counts = new Map<string, number>();
  for (const { netId } of items) counts.set(board.netName(netId) ?? "no net", (counts.get(board.netName(netId) ?? "no net") ?? 0) + 1);
  return Object.fromEntries([...counts].sort(([, a], [, b]) => b - a));
}

/** What is new and how much is gone. Copper has no names, so more than a few tracks or vias are counted by net. */
export function changedIds(before: BoardModel, after: BoardModel): Fields {
  const created: Fields = {};
  const removed: Fields = {};
  for (const [name, key] of Object.entries(COLLECTIONS)) {
    const was = new Set(before.pcb[key].map((item) => item.id));
    const is = new Set(after.pcb[key].map((item) => item.id));
    const added = [...is].filter((id) => !was.has(id));
    const gone = [...was].filter((id) => !is.has(id)).length;
    const copper = key === "traces" || key === "vias" ? after.pcb[key] : null;
    if (copper && added.length > MAX_COPPER_IDS) created[name] = { count: added.length, by_net: countByNet(after, copper.filter(({ id }) => !was.has(id))) };
    else if (added.length) created[name] = listed(added, MAX_LISTED_IDS);
    if (gone) removed[name] = gone;
  }
  return { ...(Object.keys(created).length ? { created } : {}), ...(Object.keys(removed).length ? { removed_counts: removed } : {}) };
}

/** Says what stood in the way: which rule, which copper, where, and by how much. */
export function explainRefusal(board: BoardModel, result: Extract<DesignerDispatchResult, { ok: false }>): { message: string; data: Fields } {
  if (result.code === "PCB_COPPER_ILLEGAL") {
    const shown = result.violations.slice(0, 12);
    const first = shown[0] ? violationRow(board, shown[0]) : null;
    const at = first?.at_mm ? ` at ${JSON.stringify(first.at_mm)}` : "";
    return { message: `${result.refusedCount} rule violation(s) block this copper. First: ${first ? `${String(first.rule)}, ${(first.between as string[]).join(" and ")}${at}: ${String(first.message)}` : result.detail}`,
      data: { blocked_by: shown.map((item) => violationRow(board, item)), blocked_count: result.refusedCount } };
  }
  if (result.code === "REVISION_CONFLICT") return { message: "The design changed while this edit was prepared. Read the board and send the edit again.", data: {} };
  if (result.code === "FOOTPRINT_PIN_MISMATCH" || result.code === "INVALID_PIN_MAP") {
    const ref = board.pcb.placements.find((item) => item.partId === result.partId)?.reference ?? "The part";
    if (result.code === "INVALID_PIN_MAP") return { message: `${ref}: ${result.detail}.`, data: { ref } };
    return { message: `${ref} is connected at ${result.missingPinNumbers.map((pin) => `${ref}.${pin}`).join(", ")}, and the new footprint has no pad for that.`, data: { ref } };
  }
  if (result.code === "NET_MERGE_REQUIRES_CONFIRM") {
    return { message: `This would join the nets ${result.nets.map((net) => net.name ?? `a net without a name (${net.pinCount} pins)`).join(" and ")} into one.`, data: {} };
  }
  const { ok: _ok, code, ...detail } = result as { ok: false; code: string } & Fields;
  return { message: `${code}: ${typeof detail.detail === "string" ? detail.detail : typeof detail.message === "string" ? detail.message : JSON.stringify(detail)}`, data: {} };
}

/**
 * One edit, one revision, one undo step. The result says what the board looks like afterwards: which
 * connections opened or closed, and which findings are new. A dry run goes through the same handlers.
 */
export async function runBoardEdit(
  deps: BoardToolDeps, context: AiToolExecutionContext, designer: DesignerSDK, input: unknown, edit: BoardEdit,
): Promise<AiToolResult> {
  const args = input as { dry_run?: boolean; skip_drc?: boolean; action_id?: string };
  const { before, commands, notes = [] } = edit;
  const achieved = (after: BoardModel, drc: DrcReport | null) => {
    const text = typeof edit.summary === "function" ? edit.summary(after, drc) : edit.summary;
    return text ? ` ${text}` : "";
  };
  const { designId, revision } = before.pcb;
  const kind = edit.kind ?? "designer_pcb_edit";
  const actionId = args.action_id?.trim();
  if (actionId && !isValidActionId(actionId)) throw new BoardInputError("Malformed action_id. Write <verb>_<key>, e.g. route_USB_1: the verb is letters and digits and starts with a letter.");
  if (!commands.length) return success(context, `Nothing to change.${achieved(before, null)}`, { status: "unchanged", design_revision: revision, ...edit.describe?.(before, edit.circuit ?? null), ...(notes.length ? { notes } : {}) });
  const command: DesignerCommand = commands.length === 1 ? commands[0]! : { type: "batch_commands", commands: commands as DesignerBatchableCommand[] };
  const wantsDrc = edit.refuseNewErrors !== undefined || (!edit.leavesBoard && !args.skip_drc && checksAreQuick(designId));
  const drcBefore = wantsDrc ? await checkBoard(designer, designId, revision) : null;
  context.signal?.throwIfAborted();

  const circuitReport = (after: SchematicModel | null): Fields => edit.circuit && after ? { ...circuitDelta(edit.circuit, after, edit.askedPins),
    erc: ercDelta(edit.circuit, after, designer.checkSchematicProjection(edit.circuit.schematic), designer.checkSchematicProjection(after.schematic)) } : {};
  /** The check of the result, when the preview already made it. */
  let judged: DrcReport | null = null;
  const report = async (after: BoardModel, circuit: SchematicModel | null, status: string, opening: string): Promise<AiToolResult> => {
    const drcAfter = !drcBefore ? null : judged ?? (status === "dry_run"
      ? await designer.checkPcbProjection(after.pcb, context.signal) : await checkBoard(designer, designId, after.pcb.revision));
    return success(context, `${opening}${achieved(after, drcAfter)}`, {
      status, design_revision: status === "dry_run" ? revision : after.pcb.revision,
      ...(status === "dry_run" ? { ...changedIds(before, after), created: undefined } : changedIds(before, after)),
      ...edit.describe?.(after, circuit),
      ...circuitReport(circuit),
      ...(edit.leavesBoard ? {} : { connections: connectionDelta(before, after),
        drc: drcBefore && drcAfter ? drcDelta(drcBefore, drcAfter, after)
          : { not_checked: args.skip_drc ? "Left out as asked. Call designer_run_drc before you rely on this board." : "A check of this board takes long. Call designer_run_drc when you need the result." } }),
      ...(notes.length ? { notes } : {}),
    });
  };
  const refused = (result: Extract<DesignerDispatchResult, { ok: false }>): AiToolResult => {
    const { message, data } = explainRefusal(before, result);
    return refusal(context, result.code, `Nothing was changed. ${message}`, { status: "refused", design_revision: revision, ...data, ...(notes.length ? { notes } : {}) });
  };

  const preview = () => designer.previewCommand(designId, command, DESIGNER_EDITOR_SESSIONS[editorOf(kind)]);
  if (args.dry_run || edit.refuseNewErrors !== undefined) {
    const tried = await preview();
    if (!tried.result.ok) return refused(tried.result);
    if (!tried.pcb) throw new Error("A command preview returned no board.");
    const after = await boardOf(designer, tried.pcb);
    if (edit.refuseNewErrors !== undefined && drcBefore) {
      judged = await designer.checkPcbProjection(after.pcb, context.signal);
      const broken = newErrors(drcBefore, judged);
      if (broken.length) return refusedFor(after, broken, edit.refuseNewErrors);
    }
    if (args.dry_run) return report(after, tried.schematic && new SchematicModel(tried.schematic), "dry_run", `Dry run: ${edit.toolName} would be accepted. Nothing was stored.`);
  }

  const id = crypto.randomUUID();
  const staged = await stageNativeProposal(deps, context, input, { id, toolName: edit.toolName, kind, designId, baseRevision: revision,
    operations: [command], warnings: [], expectedUnits: 1, ...(actionId ? { actionId } : {}),
    envelope: { id, kind, toolName: edit.toolName, designId, baseRevision: revision, operations: [command] } });
  const outcome = (staged.data as { outcome?: { status: string; resultJson?: string } | null } | null)?.outcome;
  const receipts = outcome?.resultJson ? (JSON.parse(outcome.resultJson) as { receipts: DesignerOperationReceipt[] }).receipts : [];
  const failed = receipts.map((item) => item.result).find((item): item is Extract<DesignerDispatchResult, { ok: false }> => !item.ok);
  if (failed) return refused(failed);
  if (outcome?.status === "failed" && !receipts.length) {
    // A refusal that rolled its transaction back leaves no receipt; the same command says the reason again.
    const { result } = await preview();
    if (!result.ok) return refused(result);
  }
  // Waiting for the user, a used action_id, or a failure without a receipt: the proposal's own words are the answer.
  if (!staged.ok || (staged.modelData as { status?: string } | undefined)?.status !== "ok") return notes.length ? { ...staged, modelData: { ...staged.modelData as Fields, notes } } : staged;
  const after = await readBoard(designer, { designId });
  const circuit = edit.circuit ? await readSchematic(designer, designId) : null;
  return report(after, circuit, "applied", `${edit.toolName}: applied as one undo step.`);

  function refusedFor(after: BoardModel, broken: DrcViolation[], advice: string): AiToolResult {
    const rows = broken.slice(0, MAX_PROBLEMS).map((item) => violationRow(after, item));
    const { rule, between, at_mm, message } = rows[0]!;
    return refusal(context, "breaks_design_rules", `Nothing was changed. This would add ${broken.length} design rule error(s). First: ${String(rule)}, ${(between as string[]).join(" and ")}` +
      `${at_mm ? ` at ${JSON.stringify(at_mm)}` : ""}: ${String(message)}. ${advice}`,
      { status: "refused", design_revision: revision, blocked_by: rows, blocked_count: broken.length, ...(notes.length ? { notes } : {}) });
  }
}
