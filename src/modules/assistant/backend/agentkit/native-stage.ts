import type { AiToolExecutionContext } from "agentkit/core";
import type { AiToolResult } from "agentkit/contracts";
import type { AssistantStore, ProposalRecord, ProposalService } from "agentkit/host";
import type { NativeContextStore } from "./native-context-store";
import { argumentFingerprint, commandRisk, dispatchedContent, isMcpScope, nativeIdentity, authorizeNativeProposal } from "./native-identity";
import { PROPOSAL_NOTE } from "../tools/designer-tools";

export interface NativeStageDeps {
  store: AssistantStore;
  proposals: ProposalService;
  actorScope: string;
  readOnly?: boolean;
  contextStore?: NativeContextStore;
}

export interface NativeBuiltProposal {
  id: string;
  toolName: string;
  kind: string;
  designId: string;
  baseRevision: number | null;
  operations: unknown[];
  warnings: string[];
  expectedUnits: number;
  envelope: Record<string, unknown>;
  actionId?: string;
}

export function nativeScope(actorScope: string, designId: string, chatId: string): string {
  return `${actorScope}:chat:${chatId}:design:${designId}`;
}

export function isMalformedActionWarning(warning: string): boolean {
  return warning.startsWith("Ignored malformed action_id");
}

/** Most warnings of a proposal name parts of the request that were left out. These two do not. */
export function leavesNothingOut(warning: string): boolean {
  return isMalformedActionWarning(warning) || warning.startsWith(PROPOSAL_NOTE);
}

export function scopeDesign(scopeKey: string): string {
  return scopeKey.slice(scopeKey.lastIndexOf(":design:") + ":design:".length);
}

/** Why a used action_id was refused, and what to do. */
export function actionReuse(toolName: string, otherDesign = false): string {
  return `OPERATION_IDENTITY_CONFLICT: This action_id was already used by ${toolName} ${otherDesign ? "for another design" : "with other arguments"}. Use a new one.`;
}

export function nativeToolFailure(message: string, context: AiToolExecutionContext): AiToolResult<null> {
  return { ok: false, status: "partial", data: null, warnings: [message], sources: [],
    truncated: false, limits: context.limits, summary: message };
}

export async function findNativeDuplicate(
  deps: NativeStageDeps, context: AiToolExecutionContext, toolName: string,
  input: unknown, scopeKey: string, actionId: string,
): Promise<AiToolResult | null> {
  const prior = await deps.store.proposals.getByActionId(scopeKey, actionId);
  if (!prior) return null;
  if (prior.chatId !== context.chatId || prior.toolName !== toolName || nativeIdentity(prior).actorScope !== deps.actorScope ||
      nativeIdentity(prior).argumentFingerprint !== argumentFingerprint(input)) {
    return nativeToolFailure(actionReuse(prior.toolName), context);
  }
  const outcome = prior.operationId ? await deps.store.proposals.getOutcome(prior.operationId) : null;
  const status = prior.status === "applied" ? outcome?.status === "partial" ? "partial" : "already_applied" :
    prior.status === "rejected" || prior.status === "failed" || prior.status === "invalidated" ? prior.status : "pending";
  return proposalResult(prior, context, status, outcome);
}

export async function stageNativeProposal(
  deps: NativeStageDeps, context: AiToolExecutionContext, input: unknown, built: NativeBuiltProposal,
): Promise<AiToolResult> {
  if (deps.readOnly) return nativeToolFailure("READ_ONLY: native writes are disabled.", context);
  if (!context.chatId) return nativeToolFailure("Chat context missing.", context);
  context.signal?.throwIfAborted();
  const scopeKey = nativeScope(deps.actorScope, built.designId, context.chatId);
  const fingerprint = argumentFingerprint(input);
  const actionId = built.actionId ?? `native_${argumentFingerprint([deps.actorScope, context.chatId, context.runId, built.toolName, fingerprint])}`;
  const duplicate = await findNativeDuplicate(deps, context, built.toolName, input, scopeKey, actionId);
  if (duplicate) return duplicate;
  let risk: ReturnType<typeof commandRisk>;
  try { risk = commandRisk(built.operations); }
  catch (error) { return nativeToolFailure(error instanceof Error ? error.message : String(error), context); }
  const cut = built.warnings.filter((warning) => warning.startsWith("Only the first"));
  const truncated = cut.length > 0;
  // Nobody has to decide about a harmless edit that is too long: a client sends it again in parts.
  if (truncated && risk !== "destructive" && isMcpScope(deps.actorScope)) return nativeToolFailure(`${cut.map((warning) => warning.replace("were included", "fit into one call")).join(" ")} Nothing was changed. Send everything again in smaller calls.`, context);
  const proposalId = built.id;
  try {
    deps.contextStore?.reserveAction({ actorScope: deps.actorScope, chatId: context.chatId,
      actionId, designId: built.designId, toolName: built.toolName, argumentFingerprint: fingerprint, proposalId });
  } catch (error) { return nativeToolFailure(error instanceof Error ? error.message : String(error), context); }
  let proposal: ProposalRecord;
  try { proposal = await deps.proposals.stage({
    id: proposalId, chatId: context.chatId, runId: context.runId, scopeKey, actionId,
    toolName: built.toolName, kind: built.kind, risk, operations: built.operations,
    warnings: built.warnings, truncated,
    revisionAtCreate: built.baseRevision === null ? undefined : String(built.baseRevision),
    envelope: { ...built.envelope, nativeIdentity: { actorScope: deps.actorScope,
      argumentFingerprint: fingerprint, expectedUnits: built.expectedUnits,
      envelopeFingerprint: argumentFingerprint(dispatchedContent(built.kind, built.envelope)) } },
  }); } catch (error) {
    const duplicate = await findNativeDuplicate(deps, context, built.toolName, input, scopeKey, actionId);
    if (duplicate) return duplicate;
    return nativeToolFailure(error instanceof Error ? error.message : String(error), context);
  }
  return executeStagedProposal(deps, context, proposal, fingerprint);
}

async function executeStagedProposal(
  deps: NativeStageDeps, context: AiToolExecutionContext, proposal: ProposalRecord, fingerprint: string,
): Promise<AiToolResult> {
  const { scopeKey, toolName, kind, risk } = proposal;
  const revision = proposal.revisionAtCreate ?? null;
  const scopedDestructiveGrant = risk === "destructive" && deps.proposals.policy.list(proposal.chatId).some((grant) =>
    (grant.actorId === undefined || grant.actorId === deps.actorScope) && grant.scopeKey === scopeKey &&
    grant.toolName === toolName && grant.proposalKind === kind && grant.maxRisk === "destructive" &&
    (grant.payloadFingerprint === undefined || grant.payloadFingerprint === fingerprint) &&
    (grant.revision === undefined || grant.revision === revision) &&
    deps.proposals.policy.isAutoApplyAllowed({ chatId: proposal.chatId, toolName, proposalKind: kind,
      scopeKey, risk, actorId: grant.actorId, payloadFingerprint: fingerprint, revision }));
  const placement = proposal.kind === "designer_place_components" ? proposal.envelope.payload as
    { requiresPartialConfirmation?: boolean } | undefined : undefined;
  const malformedAction = proposal.warnings.some(isMalformedActionWarning);
  if ((risk === "destructive" && !scopedDestructiveGrant) || placement?.requiresPartialConfirmation || malformedAction ||
      proposal.truncated || nativeIdentity(proposal).expectedUnits === 0) {
    return proposalResult(proposal, context, "pending", null);
  }
  await deps.proposals.approve({ proposalId: proposal.id, actor: "policy", policyId: scopedDestructiveGrant ? "openpcb-native-session-grant" : "openpcb-native-default" });
  let outcome: Awaited<ReturnType<ProposalService["apply"]>>;
  try { outcome = await deps.proposals.apply({ proposalId: proposal.id, operationId: `native:${proposal.id}`,
    signal: context.signal, authorize: (item) => authorizeNativeProposal(item, deps.actorScope, deps.readOnly) });
  } catch (error) {
    const failed = await deps.store.proposals.get(proposal.id) ?? proposal;
    const result = proposalResult(failed, context, "partial", failed.operationId ? await deps.store.proposals.getOutcome(failed.operationId) : null);
    const message = error instanceof Error ? error.message : String(error);
    return { ...result, ok: false, warnings: [...result.warnings, message], summary: message };
  }
  const finalized = await deps.store.proposals.get(proposal.id) ?? proposal;
  return proposalResult(finalized, context, outcome.status === "applied" ? "ok" : "partial", outcome);
}

/**
 * What to do about a call that was cut and is held. Any other edit changes the revision the held part was
 * built on, so it can never be applied together with a further call for the rest.
 */
function cutAdvice(proposal: ProposalRecord): string {
  return proposal.risk === "destructive"
    ? "Nothing was applied yet. Do not edit this design until the user has decided, or this proposal can no longer be applied; then read the design and send what is left."
    : "Nothing was applied. Send the whole request again in smaller calls within this limit, each with a new action_id; they apply at once. " +
      "Do not wait for this proposal or ask the user to apply it: it is replaced by those calls.";
}

const REPEATED = ". This action_id was carried out before, so nothing was changed now. To make the edit again, for example after an undo, send a new action_id.";

function proposalResult(
  proposal: ProposalRecord, context: AiToolExecutionContext,
  status: "ok" | "partial" | "pending" | "already_applied" | "rejected" | "failed" | "invalidated",
  outcome: Awaited<ReturnType<ProposalService["apply"]>> | null,
): AiToolResult {
  const blocked = status === "pending" && proposal.status !== "pending";
  const closed = status === "rejected" || status === "failed" || status === "invalidated";
  const failed = status === "partial" || blocked || closed;
  const reason = closed ? proposal.reason ?? proposal.decision?.reason : undefined;
  const warnings = [...proposal.warnings, ...(blocked ? [`Proposal is ${proposal.status}; inspect before retrying.`] : []),
    ...(closed ? [`This action_id is closed: its proposal is ${status}${reason ? ` (${reason})` : ""}. To try again, send a new action_id (for a tool without one, changed arguments).`] : []),
    ...(proposal.truncated && status === "pending" && !blocked ? [cutAdvice(proposal)] : [])];
  return {
    ok: !failed, status: failed ? "partial" : "ok",
    data: { proposalId: proposal.id, status: proposal.status, kind: proposal.kind, risk: proposal.risk,
      operationCount: proposal.operations.length, envelope: proposal.envelope, outcome },
    modelData: { status, ...(reason ? { reason } : {}), appliedCount: outcome?.appliedOps ?? 0, ...modelDomainOutcome(outcome),
      skipped: [...warnings.filter((warning) => !warning.startsWith(PROPOSAL_NOTE)).map((reason) => ({ id: "build", reason })),
        ...(outcome?.failedOps.map((item) => ({ id: String(item.opIndex), reason: item.error })) ?? [])] },
    summary: `${status}: ${proposal.toolName}${status === "already_applied" && isMcpScope(nativeIdentity(proposal).actorScope) ? REPEATED : ""}`, warnings, sources: [],
    truncated: proposal.truncated, limits: context.limits,
  };
}

export function modelDomainOutcome(outcome: Awaited<ReturnType<ProposalService["apply"]>> | null): Record<string, unknown> {
  if (!outcome?.resultJson) return {};
  const decoded = JSON.parse(outcome.resultJson) as {
    designId: string;
    receipts: Array<{ commandId: string; result: { ok: boolean; revision?: number; createdEntityId?: string | null; code?: string } }>;
    creations: Array<{ design: { id: string; name: string; revision: number } }>;
  };
  const results = decoded.receipts.slice(0, 100).map(({ commandId, result }) => ({ commandId,
    ok: result.ok, ...(result.revision === undefined ? {} : { revision: result.revision }),
    ...(result.createdEntityId === undefined ? {} : { createdEntityId: result.createdEntityId }),
    ...(result.code === undefined ? {} : { code: result.code }) }));
  return { designId: decoded.designId, results, creations: decoded.creations.slice(0, 100).map(({ design }) => ({
    id: design.id, name: design.name, revision: design.revision })),
    ...(decoded.receipts.length > 100 ? { omittedResultCount: decoded.receipts.length - 100 } : {}) };
}
