import { AgentKitClientError, type AgentKitClient } from "agentkit/client";
import type { ProposalDto } from "agentkit/contracts";
import type { ProposalPresentation } from "./agentkit-projections";
import { assistantRequest } from "./client";

interface Connection { base: string; client: AgentKitClient }
const FINISHED = new Set<ProposalDto["status"]>(["applied", "failed", "rejected", "invalidated"]);

export function readPresentation(base: string, id: string, signal?: AbortSignal): Promise<ProposalPresentation> {
  return assistantRequest<ProposalPresentation>(base, `/v1/proposals/${encodeURIComponent(id)}/presentation`, { signal });
}

/** The recorded end of a proposal, `null` while it has none or it cannot be read. */
export async function readSettled(base: string, id: string): Promise<ProposalPresentation | null> {
  const presentation = await readPresentation(base, id).catch(() => null);
  return presentation?.status && FINISHED.has(presentation.status) ? presentation : null;
}

/** The backend words its refusals for the user; only a lost response needs our own words. */
function refusal(cause: unknown, lost: string): Error {
  if (!(cause instanceof AgentKitClientError)) return new Error(lost);
  return new Error(cause.code === "invalid_proposal_transition" ? "This proposal was already decided." : cause.detail ?? cause.message);
}

/**
 * Approve once, then apply under the proposal's own operation identity, so a retry replays the
 * recorded outcome. Resolves with the final state, a recorded failure included; a lost response
 * rejects even when the change landed.
 */
export async function applyProposal({ base, client }: Connection, { id, status }: Pick<ProposalDto, "id" | "status">): Promise<ProposalPresentation> {
  if (status === "pending") {
    try { await client.approveProposal({ proposalId: id }, {}); }
    catch (cause) {
      // The approval may have landed although its response was lost.
      if ((await readPresentation(base, id).catch(() => null))?.status !== "approved") throw refusal(cause, "Proposal approval failed. Retry to reconcile.");
    }
  }
  try { await client.applyProposal({ proposalId: id }, { operationId: `native:${id}` }); }
  catch (cause) {
    const settled = cause instanceof AgentKitClientError ? await readSettled(base, id) : null;
    if (settled) return settled;
    throw refusal(cause, "Proposal apply failed. Retry: a change that already landed is not repeated.");
  }
  return readPresentation(base, id);
}

export async function rejectProposal({ client }: Connection, id: string): Promise<void> {
  try { await client.rejectProposal({ proposalId: id }, {}); }
  catch (cause) { throw refusal(cause, "Proposal rejection failed. Try again."); }
}
