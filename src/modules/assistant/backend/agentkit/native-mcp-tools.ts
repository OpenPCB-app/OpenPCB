import { AiToolRegistry, ExecutionBudgetError, type AiTool, type AiToolExecutionContext } from "agentkit/core";
import type { AiJsonSchemaObject, AiToolResult } from "agentkit/contracts";
import { AgentKitHostError, type ToolSetContributor } from "agentkit/host";
import { AppError } from "../../../../core/contracts/errors";
import { MODULE_SDK_TOKENS, type DesignerSDK } from "../../../../sdks";
import { createNativeToolContributor, type NativeToolContributorOptions } from "./native-tools";
import { registerExtendedReadTools } from "../tools/read-tools";
import { registerBoardTools } from "../tools/board";
import type { NativeMcpActors } from "./native-mcp-actors";
import type { NativeContextStore } from "./native-context-store";
import type { McpImages } from "./native-mcp-images";
import { nativeToolFailure } from "./native-stage";
import { isValidActionId } from "../tools/action-id";
import { mcpToolResult } from "./native-mcp-result";
import { proposalTools, type ProposalWaits } from "./native-mcp-proposals";

export function createNativeMcpContributor(options: Omit<NativeToolContributorOptions, "actorScope"> & {
  actors: NativeMcpActors; contextStore: NativeContextStore; waits: ProposalWaits; images: McpImages;
}): ToolSetContributor {
  return {
    namespace: "openpcb",
    async contribute(contribution) {
      if (!contribution.actorId || !contribution.chatId) return [];
      const actorScope = options.actors.register(contribution.actorId, contribution.chatId);
      const native = await createNativeToolContributor({ ...options, actorScope }).contribute(contribution);
      const extended = new AiToolRegistry();
      registerExtendedReadTools(extended, options.context);
      registerBoardTools(extended, { ...options, actorScope });
      return [...native, ...extended.list()].map((tool): AiTool => ({ definition: sessionDefinition(tool.definition),
        execute: (context, input) => runSessionTool(options, actorScope, tool, context, input) }))
        .concat(pinTool(options, actorScope), proposalTools(options, actorScope))
        .map((tool): AiTool => ({ definition: tool.definition, execute: (context, input) => executeSessionTool(options, tool, context, input) }));
    },
  };
}

type McpOptions = Parameters<typeof createNativeMcpContributor>[0];

/** The one exit for every MCP tool: what leaves here is all the client learns about the call. */
async function executeSessionTool(options: McpOptions, tool: AiTool, context: AiToolExecutionContext, input: unknown): Promise<AiToolResult> {
  try {
    return mcpToolResult(tool.definition, await tool.execute(context, input));
  } catch (error) {
    if (context.signal?.aborted || isControlFlow(error)) throw error;
    options.context.logger.error("mcp tool failed", { id: context.runId, tool: tool.definition.name,
      errorMessage: error instanceof Error ? error.message : String(error) });
    return mcpToolResult(tool.definition, unexpectedFailure(tool, context, error));
  }
}

function isControlFlow(error: unknown): boolean {
  return error instanceof AgentKitHostError || error instanceof ExecutionBudgetError ||
    (error instanceof Error && (error.name === "AbortError" || error.message === "MCP_ACTOR_DENIED"));
}

/** Only an AppError message is written for callers; any other text may carry host internals and stays in the log. */
function unexpectedFailure(tool: AiTool, context: AiToolExecutionContext, error: unknown): AiToolResult {
  const cause = error instanceof AppError ? error.message : "OpenPCB hit an internal error";
  const advice = tool.definition.effect === "write"
    ? "The change may have been applied in part: read the design before you try again."
    : "The design was not changed. Check the arguments and try once more; if it fails again, tell the user.";
  const errorMessage = `${tool.definition.name} failed: ${cause.replace(/\.$/, "")} (ref: ${context.runId}, in the OpenPCB log). ${advice}`;
  return { ok: false, data: { errorCode: "exec_failed", errorMessage, phase: "execution", retryable: tool.definition.effect !== "write" },
    summary: errorMessage, warnings: [], sources: [], truncated: false, limits: context.limits };
}

/** Tools that answer without a design, and take one into account when there is one. */
const DESIGN_OPTIONAL: ReadonlySet<string> = new Set(["pcb_calculate"]);

async function runSessionTool(
  options: McpOptions, actorScope: string, tool: AiTool, context: AiToolExecutionContext, input: unknown,
): Promise<AiToolResult> {
  if (!context.chatId || !options.actors.has(actorScope, context.chatId)) throw new Error("MCP_ACTOR_DENIED");
  context.signal?.throwIfAborted();
  const acceptsDesign = Boolean(tool.definition.inputSchema.properties?.designId);
  const args = input && typeof input === "object" ? { ...input as Record<string, unknown> } : {};
  // Every write takes an action_id, also those whose schema is older than it.
  const { action_id: _key, ...named } = args;
  const unknown = unknownArgument(tool.definition.inputSchema, tool.definition.effect === "write" ? named : args);
  if (unknown) return nativeToolFailure(`${tool.definition.name}: ${unknown} Nothing was changed.`, context);
  if (typeof args.action_id === "string" && args.action_id.trim() && !isValidActionId(args.action_id.trim())) {
    return nativeToolFailure(`Malformed action_id "${args.action_id}", so nothing was changed. Write <verb>_<key>, e.g. place_R1_1, or leave it out.`, context);
  }
  if (acceptsDesign) {
    const target = await resolveSessionDesign(options, actorScope, context.chatId, args.designId);
    if (!("errorCode" in target)) {
      await bindSession(options, context.chatId, target.designId);
      args.designId = target.designId;
    } else if (args.designId !== undefined || !DESIGN_OPTIONAL.has(tool.definition.name)) return targetRefusal(context, target);
  }
  const result = await followChosenDesign(options, actorScope, context.chatId, tool.definition.name, args,
    await tool.execute(context, acceptsDesign ? args : input));
  return withCreatedParts(options, withProposalReference(result));
}

/**
 * The first field that the tool would ignore. The schemas shared with the in-app assistant do not close
 * their objects, and an agent would take a misspelt field for obeyed.
 */
export function unknownArgument(schema: AiJsonSchemaObject, value: unknown, path = ""): string | null {
  if (Array.isArray(value)) {
    return schema.items ? first(value, (item, index) => unknownArgument(schema.items!, item, `${path}[${index}]`)) : null;
  }
  if (!schema.properties || !value || typeof value !== "object") return null;
  const names = Object.keys(schema.properties);
  return first(Object.entries(value), ([name, item]) => {
    const known = Object.hasOwn(schema.properties!, name) ? schema.properties![name]! : null;
    if (known) return unknownArgument(known, item, path ? `${path}.${name}` : name);
    return schema.additionalProperties ? null : `There is no field "${name}"${path ? ` in ${path}` : ""}. The fields are: ${names.join(", ")}.`;
  });
}

function first<T, R>(items: T[], look: (item: T, index: number) => R | null): R | null {
  for (const [index, item] of items.entries()) {
    const found = look(item, index);
    if (found) return found;
  }
  return null;
}

/**
 * The host answers with ids of what it created; a client goes on with references, so placed components get theirs.
 * Placing a component with a value takes two commands, which are one row.
 */
async function withCreatedParts(options: McpOptions, result: AiToolResult): Promise<AiToolResult> {
  const model = result.modelData as { designId?: string; results?: Array<{ commandId: string; createdEntityId?: string | null }> } | undefined;
  if (!model?.designId || !model.results?.some((item) => item.createdEntityId)) return result;
  const designer = options.context.sdk.get<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
  const parts = new Map((await designer?.getSchematicProjection(model.designId))?.parts.map((part) => [part.id, part]));
  const lastOf = new Map(model.results.map((item) => [item.createdEntityId, item]));
  const results = model.results.filter((item) => !item.createdEntityId || lastOf.get(item.createdEntityId) === item).map(({ commandId: _host, ...item }) => {
    const part = parts.get(item.createdEntityId ?? "");
    return part ? { ref: part.reference, component: part.symbol.name, ...(part.value ? { value: part.value } : {}), x_mm: part.positionNm.x / 1e6, y_mm: part.positionNm.y / 1e6, ...item } : item;
  });
  return { ...result, modelData: { ...model, results } };
}

/** The staged envelope can be large and is for the app's proposal card; the client gets identity, verdict and counts. */
function withProposalReference(result: AiToolResult): AiToolResult {
  if (!result.data || typeof result.data !== "object" || !("proposalId" in result.data)) return result;
  const data = result.data as { proposalId: string; status: string; kind: string; risk: string;
    envelope?: { designId?: string; baseRevision?: number | null };
    outcome?: { appliedOps: number; failedOps: Array<{ error: string }> } | null };
  const failed = data.outcome?.failedOps ?? [];
  const model = result.modelData && typeof result.modelData === "object" ? result.modelData as Record<string, unknown> : {};
  const waits = model.status === "pending" && data.status === "pending";
  // The app reads "partial" as "not fully applied"; a client must not take it for "something was applied".
  const nothingApplied = model.status === "partial" && !data.outcome?.appliedOps;
  const message = result.summary?.replace(/^partial: /, "");
  // An apply that threw can leave the proposal open: whether it changed the design is then unknown.
  const verdict = !nothingApplied ? {} : ["failed", "rejected", "invalidated"].includes(data.status)
    ? { status: data.status, summary: `${data.status}: ${message}` }
    : { status: "error", summary: message, errorMessage: `${message} The edit may have been applied: read the design before you try again.` };
  return { ...result, ...(verdict.summary ? { summary: verdict.summary } : {}), modelData: { proposalId: data.proposalId, proposalStatus: data.status, kind: data.kind, risk: data.risk,
    designId: data.envelope?.designId, baseRevision: data.envelope?.baseRevision, failedCount: failed.length,
    ...(!result.ok && failed.length ? { errorMessage: `${data.outcome!.appliedOps} applied, ${failed.length} failed: ${failed[0]!.error}` } : {}),
    ...(waits ? { nextStep: "The user decides this in OpenPCB. Tell them, then call assistant_await_proposal with this proposalId. " +
      "Any other edit of this design makes the proposal impossible to apply." } : {}),
    ...model, ...(verdict.status ? { status: verdict.status } : {}), ...("errorMessage" in verdict ? { errorMessage: verdict.errorMessage } : {}) } };
}

const PIN_FOLLOWS = "an existing designer_use_design pin moves with it; the result's session field states what later calls without designId do.";
const SESSION_NOTES: Record<string, string> = {
  designer_create_design: `In an MCP session this also works while another design is bound: the session moves to the new design, and ${PIN_FOLLOWS} ` +
    "To make a retry safe, also pass action_id, e.g. create_PowerSupply_1: within this MCP session, repeating it with the same arguments " +
    "creates nothing new. A new session does not know the key: after a reconnect, call designer_list_designs before retrying.",
  designer_resolve_design: `In an MCP session, allowAlreadyBound: true moves an already bound session to the match, and ${PIN_FOLLOWS} ` +
    "Without it, a bound session and its pin stay as they are.",
  compile_circuit: "So far it knows one block, the LED indicator. Build any other circuit from placed parts and schematic_connect.",
  designer_propose_schematic_deletions: "Tracks and vias of the deleted connections stay on the board: remove them with pcb_edit_copper once the deletion was applied.",
  designer_get_schematic_connectivity: "For more than about 30 parts the answer is cut. designer_get_pcb_state with include [\"nets\"] lists every net with its pins in a short form.",
  designer_propose_schematic_edits: "In an MCP session use this to place parts only and connect them afterwards with schematic_connect, which takes all nets of a circuit in one call.",
  designer_propose_schematic_wires: "In an MCP session prefer schematic_connect: all nets of a circuit in one call, all or nothing, and it leaves finished parts of the sheet where they are.",
  designer_propose_schematic_updates: "In an MCP session change values, part numbers and references with designer_edit_parts, net names with designer_rename_nets, and positions with schematic_arrange, which works in millimetres.",
  designer_arrange_schematic: "In an MCP session schematic_arrange can also move single parts, and reports what overlaps.",
};

function sessionDefinition(definition: AiTool["definition"]): AiTool["definition"] {
  const note = SESSION_NOTES[definition.name];
  return note ? { ...definition, description: `${definition.description} ${note}` } : definition;
}

/**
 * A design the agent asked to switch to outranks an earlier pin; a pin left behind would silently
 * send the next call without designId to the old design. A lookup or a replay switches nothing, so
 * it must not move the pin. No pin is created where none was.
 */
async function followChosenDesign(
  options: McpOptions, actorScope: string, chatId: string, toolName: string, args: Record<string, unknown>, result: AiToolResult,
): Promise<AiToolResult> {
  const data = result.data as { resolvedDesign?: { id: string }; envelope?: { designId: string } } | null;
  const model = (result.modelData ?? data) as { status?: string; appliedCount?: number } | null;
  const resolved = toolName === "designer_resolve_design" && args.allowAlreadyBound === true ? data?.resolvedDesign?.id : undefined;
  const created = toolName === "designer_create_design" && model?.appliedCount ? data?.envelope?.designId : undefined;
  const chosen = resolved ?? created;
  if (!chosen) return result;
  const bound = options.contextResolver.getPrimaryDesign(chatId)?.refId ?? null;
  const switched = bound === chosen && (resolved !== undefined || model?.status === "ok");
  if (switched && options.actors.pinnedDesign(actorScope)) options.actors.pin(actorScope, chosen);
  const pinned = options.actors.pinnedDesign(actorScope);
  const designer = options.context.sdk.get<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
  const message = !await designer?.getDesign(chosen)
    ? `Design '${chosen}' no longer exists. This call created nothing and left the session as it was; ` +
      `use a new action_id to create another design. ${TARGET_HINT}`
    : pinned === chosen ? `This session is pinned to '${chosen}'; calls without designId act on it.`
    : pinned ? `This session is pinned to '${pinned}', not to '${chosen}'; calls without designId act on '${pinned}'. ${TARGET_HINT}`
    : bound === chosen ? `This session is bound to '${chosen}' but has no pin: calls without designId act on it only while the OpenPCB UI ` +
      `shows it and are refused otherwise. ${TARGET_HINT}`
    : `This session is not bound to '${chosen}'. ${TARGET_HINT}`;
  return { ...result, modelData: { ...model, session: { boundDesignId: bound, pinnedDesignId: pinned, message } } };
}

interface TargetCandidate { designId: string; name: string | null; source: "explicit" | "pinned" | "session" | "ui-active" | "available" }
interface TargetRefusal {
  errorCode: "DESIGN_TARGET_AMBIGUOUS" | "DESIGN_TARGET_STALE" | "DESIGN_NOT_FOUND"; message: string; candidates: TargetCandidate[];
}
const TARGET_HINT = "Pass designId, or call designer_use_design to pin this session (designer_list_designs lists ids).";
const MAX_LISTED_CANDIDATES = 10;

/**
 * Explicit id, then session pin, then the UI-active design only while it agrees with the session's
 * prior binding. A target that changed under the client, or none at all, is refused, never guessed.
 */
async function resolveSessionDesign(
  options: McpOptions, actorScope: string, chatId: string, requested: unknown,
): Promise<{ designId: string } | TargetRefusal> {
  const designer = options.context.sdk.get<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
  const nameOf = async (designId: string) => (await designer?.getDesign(designId))?.head.name ?? null;
  const explicit = typeof requested === "string" ? requested : null;
  const chosen = explicit ?? options.actors.pinnedDesign(actorScope);
  if (chosen) {
    if (await nameOf(chosen) !== null) return { designId: chosen };
    const named = await designNamed(options, chosen);
    if (named) return named;
    return { errorCode: "DESIGN_TARGET_STALE", candidates: [{ designId: chosen, name: null, source: explicit ? "explicit" : "pinned" }],
      message: `The ${explicit ? "requested" : "pinned"} design '${chosen}' no longer exists. ${TARGET_HINT}` };
  }
  const active = designer?.getActiveDesignId() ?? null;
  const bound = options.contextResolver.getPrimaryDesign(chatId);
  if (active && (!bound || bound.refId === active)) return { designId: active };
  const candidates: TargetCandidate[] = bound?.refId ? [{ designId: bound.refId, name: bound.label, source: "session" }] : [];
  if (active) {
    const shown: TargetCandidate = { designId: active, name: await nameOf(active), source: "ui-active" };
    return { errorCode: "DESIGN_TARGET_AMBIGUOUS", candidates: [...candidates, shown],
      message: `This MCP session is bound to ${describeTarget(candidates[0]!)} but the OpenPCB UI now shows ` +
        `${describeTarget(shown)}; refusing to guess. ${TARGET_HINT}` };
  }
  for (const design of (await designer?.listDesigns()) ?? []) {
    if (candidates.length >= MAX_LISTED_CANDIDATES) break;
    if (design.id !== bound?.refId) candidates.push({ designId: design.id, name: design.name, source: "available" });
  }
  return { errorCode: "DESIGN_TARGET_AMBIGUOUS", candidates,
    message: "No design is open in the OpenPCB UI and this MCP session has no pinned design. " +
      `Candidates: ${candidates.length ? candidates.map(describeTarget).join(", ") : "none"}. ${TARGET_HINT}` };
}

/** People name their designs, so an exact name is as good as an id while only one design has it. */
async function designNamed(options: McpOptions, name: string): Promise<{ designId: string } | TargetRefusal | null> {
  const wanted = name.trim().toLowerCase();
  const designs = (await options.context.sdk.get<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER)?.listDesigns()) ?? [];
  const named = designs.filter((design) => design.name.trim().toLowerCase() === wanted);
  if (named.length < 2) return named[0] ? { designId: named[0].id } : null;
  const candidates: TargetCandidate[] = named.slice(0, MAX_LISTED_CANDIDATES).map((design) => ({ designId: design.id, name: design.name, source: "available" }));
  return { errorCode: "DESIGN_TARGET_AMBIGUOUS", candidates,
    message: `${named.length} designs are called "${name}": ${candidates.map((item) => item.designId).join(", ")}. Pass the id of the one you mean.` };
}

async function unknownDesignRefusal(options: McpOptions, requested: string): Promise<TargetRefusal> {
  const designer = options.context.sdk.get<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
  const candidates: TargetCandidate[] = ((await designer?.listDesigns()) ?? []).slice(0, MAX_LISTED_CANDIDATES)
    .map((design) => ({ designId: design.id, name: design.name, source: "available" }));
  return { errorCode: "DESIGN_NOT_FOUND", candidates,
    message: `Design '${requested}' does not exist, so nothing was pinned. ` +
      `Candidates: ${candidates.length ? candidates.map(describeTarget).join(", ") : "none"}. ${TARGET_HINT}` };
}

function describeTarget(candidate: TargetCandidate): string {
  return candidate.name === null ? `'${candidate.designId}'` : `"${candidate.name}" ('${candidate.designId}')`;
}

function targetRefusal(context: AiToolExecutionContext, refusal: TargetRefusal): AiToolResult {
  const errorMessage = `${refusal.errorCode}: ${refusal.message}`;
  return { ok: false, data: { errorCode: refusal.errorCode, errorMessage, candidates: refusal.candidates },
    summary: errorMessage, warnings: [errorMessage], sources: [], truncated: false, limits: context.limits };
}

async function bindSession(options: McpOptions, chatId: string, designId: string): Promise<void> {
  const designer = options.context.sdk.get<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
  const design = await designer?.getDesign(designId);
  if (!design) throw new Error(`Design '${designId}' not found.`);
  await options.contextResolver.bindDesign(chatId, { id: design.head.id, name: design.head.name });
}

function pinTool(options: McpOptions, actorScope: string): AiTool {
  return {
    definition: { name: "designer_use_design", version: "1", effect: "read", capability: "designer.read",
      description: "Pin this MCP session to a design, by id or by its exact name, so later calls do not need designId; an unknown one is refused and nothing is pinned. " +
        "Without a pin, calls follow the design focused in the OpenPCB UI only while it is this session's design: if no design is focused, " +
        "or the UI shows a different one, calls are refused with the candidate ids instead of guessing. " +
        "Pass null to drop the pin and bind the session to the design currently focused in the UI. Call designer_list_designs first to get an id.",
      inputSchema: { type: "object", properties: { designId: { type: ["string", "null"],
        description: "Id or exact name of the design to pin, or null to clear the pin." } } } },
    async execute(context, input) {
      context.signal?.throwIfAborted();
      const args = input as { designId?: string | null };
      let requested = args.designId ?? null;
      if (!context.chatId || !options.actors.has(actorScope, context.chatId)) throw new Error("MCP_ACTOR_DENIED");
      if (requested && !(await options.context.sdk.get<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER)?.getDesign(requested))) {
        const target = await designNamed(options, requested) ?? await unknownDesignRefusal(options, requested);
        if ("errorCode" in target) return targetRefusal(context, target);
        requested = target.designId;
      }
      if (requested) await bindSession(options, context.chatId, requested);
      else {
        const designer = options.context.sdk.get<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
        const active = designer?.getActiveDesignId();
        if (active) await bindSession(options, context.chatId, active);
        else {
          let prior;
          while ((prior = options.contextResolver.getPrimaryDesign(context.chatId))) options.contextStore.deleteBinding(context.chatId, prior.id);
        }
      }
      options.actors.pin(actorScope, requested);
      return { ok: true, data: { pinnedDesignId: requested }, modelData: { pinnedDesignId: requested },
        summary: requested ? `Session pinned to design '${requested}'.` : "Session pin cleared.",
        sources: [], warnings: [], truncated: false, limits: context.limits };
    },
  };
}
