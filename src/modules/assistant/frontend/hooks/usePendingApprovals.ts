import { useLayoutEffect, useRef, useState } from "react";
import { useAgentKitAppCache } from "../../../../shared/frontend/assistant/AgentKitAppProvider";
import { localApiFetch } from "../../../../shared/frontend/http/local-api";
import { committedChange, type AgentGrant, type PendingProposal, type ProposalPresentation } from "../agentkit-projections";
import { assistantRequest, jsonRequest } from "../client";
import { useClickGuard, type ProposalActions } from "../components/ProposalActions";
import { applyProposal, readPresentation, readSettled, rejectProposal } from "../proposal-decisions";
import { usePendingProposals } from "./usePendingProposals";

export type ApprovalChange = { kind: "applied" | "rejected"; designId?: string; revision?: number };
/** A proposal that did not end as the user asked. */
interface UnmetDecision { item: PendingProposal; note: string | null }
const UNMET = "openpcb.unmet-decisions";
const NOT_REJECTED: Partial<Record<PendingProposal["status"], string>> = {
  applied: "Not rejected: this change was already applied.",
  applying: "Not rejected: this change is already being applied.",
  failed: "Not rejected: applying this change was already tried and failed.",
  invalidated: "Not rejected: this change was already invalid.",
};

/** True for a moment after a card left: the next one took its place. */
function useShiftGuard(ids: string[]): boolean {
  const [guarded, guard] = useClickGuard();
  const previous = useRef(ids);
  useLayoutEffect(() => {
    const removed = previous.current.some(id => !ids.includes(id));
    previous.current = ids;
    if (removed) guard();
  }, [ids.join("|")]);
  return guarded;
}

/** Decides external agents' proposals without a chat; the backend keeps the authority over each decision. */
export function usePendingApprovals(designId: string | null, onChanged?: (change: ApprovalChange) => void) {
  const cache = useAgentKitAppCache();
  const pending = usePendingProposals(designId);
  const [deciding, setDeciding] = useState(false);
  const [announcement, setAnnouncement] = useState({ key: 0, text: "" });
  const notify = useRef(onChanged);
  notify.current = onChanged;
  // The backend lists it no more, so the app keeps it until the user has read it.
  const unmet = (cache.resources[UNMET] as Record<string, UnmetDecision> | undefined) ?? {};
  const setUnmet = (update: (previous: Record<string, UnmetDecision>) => Record<string, UnmetDecision>) =>
    cache.updateResource(UNMET, previous => update((previous as Record<string, UnmetDecision> | undefined) ?? {}));
  const waiting = pending.proposals.filter(item => !unmet[item.id]);
  const items = [...waiting, ...Object.values(unmet).map(({ item }) => item).filter(item => designId === null || item.envelope.designId === designId)]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const guarded = useShiftGuard(items.map(item => item.id));

  const find = (id: string) => {
    const item = items.find(candidate => candidate.id === id);
    if (!item) throw new Error("Proposal is no longer available.");
    return item;
  };
  const grantOf = (id: string) => {
    const item = items.find(candidate => candidate.id === id);
    return item && pending.grants.find(grant => grant.scopeKey === item.scopeKey && grant.toolName === item.toolName && grant.proposalKind === item.kind);
  };
  const announce = (text: string) => setAnnouncement(({ key }) => ({ key: key + 1, text }));
  const keep = (item: PendingProposal, presentation: ProposalPresentation, note: string | null) =>
    setUnmet(previous => ({ ...previous, [item.id]: { item: { ...item, ...presentation, status: presentation.status ?? item.status }, note } }));
  const run = async (action: () => Promise<void>) => {
    setDeciding(true);
    try { await action(); }
    catch (cause) { pending.refresh(); throw cause; }
    finally { setDeciding(false); }
  };
  // Once it landed the card leaves the list, so a lost response cannot wait for a retry.
  const settle = (item: PendingProposal) => applyProposal(cache, item).catch(async cause => {
    const settled = await readSettled(cache.base, item.id);
    if (settled) return settled;
    throw cause;
  });
  const reportChange = (presentation: ProposalPresentation) => {
    const change = committedChange(presentation);
    if (change) notify.current?.({ kind: "applied", ...change });
  };
  const withdraw = async (grant: AgentGrant) => {
    const response = await localApiFetch(`${cache.base}/v1/chats/${encodeURIComponent(grant.chatId)}/native-write-allowances/${encodeURIComponent(grant.key)}`, { method: "DELETE" });
    // The backend drops a grant with its session, so one it no longer knows is withdrawn too.
    if (!response.ok && response.status !== 404) throw new Error(`Allowance revoke failed: HTTP ${response.status}`);
    pending.refresh();
  };

  const actions: ProposalActions = {
    busy: deciding || guarded,
    apply: id => run(async () => {
      const item = find(id);
      const presentation = await settle(item);
      const end = presentation.outcome?.status ?? presentation.status;
      if (end !== "applied") keep(item, presentation, end === "rejected" ? "Not applied: this change was already rejected." : null);
      pending.refresh(id);
      announce(`${end === "applied" ? "Applied" : end === "partial" ? "Applied in part" : "Not applied"}: ${item.envelope.title}`);
      reportChange(presentation);
    }),
    reject: id => run(async () => {
      const item = find(id);
      let note: string | undefined;
      await rejectProposal(cache, id).catch(async cause => {
        const presentation = await readPresentation(cache.base, id).catch(() => null);
        note = presentation?.status && NOT_REJECTED[presentation.status];
        if (presentation && note) { keep(item, presentation, note); reportChange(presentation); }
        else if (presentation?.status !== "rejected") throw cause;
      });
      pending.refresh(id);
      announce(note ?? `Rejected: ${item.envelope.title}`);
      if (!note) notify.current?.({ kind: "rejected", designId: item.envelope.designId ?? undefined });
    }),
    allow: id => run(async () => {
      await assistantRequest(cache.base, `/v1/proposals/${encodeURIComponent(id)}/allow-session`, jsonRequest("POST", {}));
      pending.refresh();
    }),
    revoke: id => run(async () => { const grant = grantOf(id); if (grant) await withdraw(grant); }),
    isAllowed: id => Boolean(grantOf(id)),
  };
  return {
    items, waitingCount: waiting.length, actions, deciding, announcement, failing: pending.failing, grants: pending.grants,
    unmetNote: (id: string) => unmet[id]?.note ?? null,
    isUnmet: (id: string) => Boolean(unmet[id]),
    dismiss: (id: string) => run(async () => {
      // An approval cannot be withdrawn; applying one that can no longer land only records that it failed.
      if (!unmet[id]) { reportChange(await settle(find(id))); pending.refresh(id); }
      setUnmet(({ [id]: _dismissed, ...rest }) => rest);
      announce("");
    }),
    withdraw: (grant: AgentGrant) => run(() => withdraw(grant)),
  };
}
