import type { CoreBackendModuleContext } from "../../../../core/contracts/modules/backend-module";
import { MODULE_SDK_TOKENS, type DesignerSDK } from "../../../../sdks";
import { checkBoard, violationRow } from "../tools/board/board-checks";
import { BoardModel } from "../tools/board/board-model";
import type { AiTool, AiToolExecutionContext } from "agentkit/core";
import type { AiToolDefinition, AiToolResult } from "agentkit/contracts";
import type { AssistantStore, ProposalRecord, ProposalService } from "agentkit/host";
import type { ContextResolver } from "../context-resolver";
import type { NativeMcpActors } from "./native-mcp-actors";
import { modelDomainOutcome, nativeScope } from "./native-stage";

/** Below 60 s, after which a client built on the MCP SDK gives up on a call unless it is told otherwise. */
const MAX_WAIT_SECONDS = 45;
const POLL_MS = 500;
const MAX_LISTED = 50;
const OPEN = ["pending", "approved", "applying"] as const;

/**
 * The running wait of each session, by actor scope. A session runs one call at a time and AgentKit does not pass a
 * client's cancellation on, so without this an abandoned wait would hold up everything the agent does next.
 */
export type ProposalWaits = Map<string, { over: boolean }>;

interface ProposalToolOptions { context: CoreBackendModuleContext; store: AssistantStore; proposals: ProposalService; actors: NativeMcpActors; contextResolver: ContextResolver; waits: ProposalWaits }

/** How an agent learns what became of an edit that waits for the user. It sees only what its own session proposed. */
export function proposalTools(options: ProposalToolOptions, actorScope: string): AiTool[] {
  const tool = (name: string, description: string, properties: AiToolDefinition["inputSchema"]["properties"], required: string[],
    run: (context: AiToolExecutionContext, chatId: string, args: Record<string, unknown>) => Promise<AiToolResult>, effect: "read" | "write" = "read"): AiTool => ({
    definition: { name, version: "1", effect, capability: `assistant.${effect}.proposals`, description,
      inputSchema: { type: "object", properties, required, additionalProperties: false } },
    async execute(context, input) {
      context.signal?.throwIfAborted();
      if (!context.chatId || !options.actors.has(actorScope, context.chatId)) throw new Error("MCP_ACTOR_DENIED");
      return run(context, context.chatId, (input ?? {}) as Record<string, unknown>);
    },
  });
  const own = async (chatId: string, proposalId: unknown) => {
    const proposal = await options.store.proposals.get(String(proposalId));
    return proposal && isOwn(proposal, chatId) ? proposal : null;
  };
  const isOwn = (proposal: ProposalRecord, chatId: string) =>
    proposal.scopeKey.startsWith(nativeScope(actorScope, "", chatId));
  const proposalId = { type: "string" as const, description: "The proposalId from the result of the write." };
  return [
    tool("assistant_get_proposal",
      "What became of an edit this session proposed: still waiting for the user, applied (with the ids it created), rejected or failed, and why.",
      { proposalId }, ["proposalId"],
      async (context, chatId, args) => {
        const proposal = await own(chatId, args.proposalId);
        if (!proposal) return unknown(context, args.proposalId);
        const { settled: _, ...state } = await describe(options, proposal);
        return described(context, state);
      }),
    tool("assistant_list_pending_proposals",
      "The edits of this session that are not finished: they wait for the user's decision in OpenPCB, or were approved and not applied yet.",
      {}, [],
      async (context, chatId) => {
        const lists = await Promise.all(OPEN.map((status) => options.store.proposals.listByChat(chatId, { status })));
        const open = lists.flat().filter((item) => isOwn(item, chatId)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const shown = await Promise.all(open.slice(0, MAX_LISTED).map(async (item) => {
          const { settled: _, ...state } = await describe(options, item);
          return state;
        }));
        return { ...described(context, { proposals: shown, total: open.length,
          message: open.length ? `${open.length} proposal(s) not finished.` : "Nothing is waiting for the user." }), truncated: open.length > MAX_LISTED };
      }),
    tool("assistant_await_proposal",
      `Wait until the user has decided an edit this session proposed, for at most ${MAX_WAIT_SECONDS} seconds. ` +
        "Tell the user first what waits for them in OpenPCB. If it is still pending afterwards, call this again or go on with other work; " +
        "never send the edit again. Do not edit the same design meanwhile: the proposal could then no longer be applied. " +
        "Any other call of this session ends the wait, so make this call alone.",
      { proposalId, timeoutSeconds: { type: "integer", minimum: 1, maximum: MAX_WAIT_SECONDS, description: `Default ${MAX_WAIT_SECONDS}.` } }, ["proposalId"],
      async (context, chatId, args) => {
        const until = Date.now() + Number(args.timeoutSeconds ?? MAX_WAIT_SECONDS) * 1000;
        const wait = { over: false };
        options.waits.set(actorScope, wait);
        try {
          for (;;) {
            const proposal = await own(chatId, args.proposalId);
            if (!proposal) return unknown(context, args.proposalId);
            const { settled, ...state } = await describe(options, proposal);
            if (settled || wait.over || Date.now() >= until) return described(context, state);
            await pause(Math.min(POLL_MS, Math.max(1, until - Date.now())), context.signal);
          }
        } finally {
          if (options.waits.get(actorScope) === wait) options.waits.delete(actorScope);
        }
      }),
    tool("assistant_withdraw_proposal",
      "Take back an edit this session proposed and the user has not decided yet, for example because it was wrong or the design has changed since. " +
        "It disappears from OpenPCB's Assistant panel; the design is not touched. An edit that was applied is taken back with designer_undo instead.",
      { proposalId, reason: { type: "string", maxLength: 300, description: "Why, in a few words." } }, ["proposalId"],
      async (context, chatId, args) => {
        const proposal = await own(chatId, args.proposalId);
        if (!proposal) return unknown(context, args.proposalId);
        if (proposal.status !== "pending") {
          const { settled: _, ...state } = await describe(options, proposal);
          return { ...described(context, { ...state, message: `Nothing to withdraw. ${state.message}` }), ok: false };
        }
        await options.proposals.reject({ proposalId: proposal.id, decidedBy: actorScope, reason: `${WITHDRAWN}${args.reason ? `: ${String(args.reason)}` : ""}` });
        const { settled: _, ...state } = await describe(options, (await own(chatId, args.proposalId))!);
        return described(context, state);
      }, "write"),
  ];
}

/** Report current, revision-matched findings rather than attributing earlier
 * problems to the deletion. Reading a receipt must still work after closing a design. */
async function afterDeletion(options: ProposalToolOptions, designId: string) {
  const designer = options.context.sdk.get<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER);
  if (!designer) return null;
  const pcb = await designer.getPcbProjection(designId);
  if (!pcb) return null;
  const report = await checkBoard(designer, designId, pcb.revision);
  if (!report || report.revision !== pcb.revision) return null;
  const board = new BoardModel(pcb, {});
  const rows = report.violations.filter(({ code }) =>
    code === "TRACK_DANGLING" || code === "NET_ORPHANED_COPPER" || code === "UNCONNECTED_NET");
  return { design_revision: pcb.revision, total: rows.length, findings: rows.slice(0, MAX_LISTED).map((row) => violationRow(board, row)) };
}

/** `settled`: nothing the user can still do in OpenPCB would change it. */
async function describe(options: ProposalToolOptions, proposal: ProposalRecord): Promise<Record<string, unknown> & { settled: boolean; message: string }> {
  const outcome = proposal.operationId ? await options.store.proposals.getOutcome(proposal.operationId) : null;
  const designId = proposal.envelope.designId as string | undefined;
  const reason = proposal.reason ?? proposal.decision?.reason;
  const undecided = proposal.status === "pending" || proposal.status === "approved";
  // Approved by OpenPCB itself, it should have been applied within the write. The app does not show it to the user.
  const abandoned = proposal.status === "approved" && proposal.decision?.actor !== "user";
  const obstacle = undecided && proposal.revisionAtCreate !== undefined && designId
    ? await obstacleTo(options, designId, proposal.revisionAtCreate) : null;
  const deletion = proposal.kind === "designer_schematic_deletions" && proposal.status === "applied" && designId;
  const current = deletion ? await afterDeletion(options, deletion).catch(() => null) : null;
  const partial = proposal.status === "applied" && outcome?.status === "partial";
  return {
    settled: abandoned || obstacle !== null || !(OPEN as readonly string[]).includes(proposal.status),
    proposalId: proposal.id, proposalStatus: partial ? "partial" : proposal.status, kind: proposal.kind, risk: proposal.risk, designId,
    baseRevision: proposal.revisionAtCreate === undefined ? null : Number(proposal.revisionAtCreate), createdAt: proposal.createdAt,
    ...(proposal.decision ? { decidedBy: proposal.decision.actor } : {}), ...(reason ? { reason } : {}),
    ...(outcome ? { ...modelDomainOutcome(outcome), appliedCount: outcome.appliedOps, failedCount: outcome.failedOps.length,
      failures: outcome.failedOps.map((item) => item.error) } : {}),
    ...(deletion ? { current_connectivity: current ?? { unavailable: true, next: "Run designer_run_drc." } } : {}),
    ...(obstacle ? { outdated: true as const } : {}),
    message: reason?.startsWith(WITHDRAWN) ? "Withdrawn. The design was not changed." : obstacle ?? (abandoned ? MESSAGES.failed : partial ? PARTIAL : MESSAGES[proposal.status]),
  };
}

const WITHDRAWN = "Withdrawn by the agent";
const RETRY = "If the edit is still wanted, propose it again with a new action_id.";
const PARTIAL = "Applied only in part. Read the design before you go on.";
const MESSAGES: Record<ProposalRecord["status"], string> = {
  pending: "Waiting for the user, who can apply or reject it in OpenPCB's Assistant panel. Do not send it again.",
  approved: "Approved but not applied yet. The user can apply it in OpenPCB's Assistant panel. Do not send it again.",
  applying: "Being applied now. If this does not change, read the design to see whether it was applied.",
  applied: "Applied.",
  rejected: "The user rejected it. Do not propose it again unless the user asks for it.",
  failed: `It was not completed. Read the design first. ${RETRY}`,
  invalidated: `It is closed because the design changed. Read the design first. ${RETRY}`,
};

async function obstacleTo(options: ProposalToolOptions, designId: string, revision: string): Promise<string | null> {
  const head = await options.contextResolver.designHead(designId);
  if (!head) return "It can no longer be applied: its design was deleted.";
  return String(head.revision) === revision ? null
    : `It can no longer be applied: the design changed since (revision ${revision}, now ${head.revision}). Read the design first. ${RETRY}`;
}

function described(context: AiToolExecutionContext, data: Record<string, unknown> & { message: string }): AiToolResult {
  const { message, ...modelData } = data;
  return { ok: true, data: modelData, modelData, summary: message, warnings: [], sources: [], truncated: false, limits: context.limits };
}

function unknown(context: AiToolExecutionContext, proposalId: unknown): AiToolResult {
  const errorMessage = `This session has no proposal '${String(proposalId)}'. Proposals of an earlier session cannot be followed: read the design, or ask the user.`;
  return { ok: false, data: { errorCode: "PROPOSAL_NOT_FOUND", errorMessage }, summary: errorMessage, warnings: [], sources: [],
    truncated: false, limits: context.limits };
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
