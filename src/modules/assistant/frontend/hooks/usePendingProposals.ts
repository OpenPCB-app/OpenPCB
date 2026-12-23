import { useMemo, useSyncExternalStore } from "react";
import { useAgentKitAppCache } from "../../../../shared/frontend/assistant/AgentKitAppProvider";
import type { AgentGrant, PendingProposal } from "../agentkit-projections";
import { assistantRequest } from "../client";

export const PENDING_POLL_MS = 4_000;
/** Polls that fail in a row before the user is told; fewer are a restart or a short outage. */
export const FAILED_POLLS = 3;
interface PendingList { proposals: PendingProposal[]; grants: AgentGrant[] }
const NONE: PendingList & { failing: boolean } = { proposals: [], grants: [], failing: false };

/** One poll per backend and design, shared by every mounted view, only while the window is visible. */
function createPendingPoll(base: string, designId: string | null) {
  const path = `/v1/proposals/pending${designId === null ? "" : `?designId=${encodeURIComponent(designId)}`}`;
  const listeners = new Set<() => void>();
  let list = NONE;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | null = null;
  let outdated = false;

  const publish = (next: typeof NONE) => { list = next; for (const listener of listeners) listener(); };
  const poll = async () => {
    clearTimeout(timer);
    if (request || !listeners.size || document.hidden) return;
    const own = request = new AbortController();
    outdated = false;
    try {
      const next = await assistantRequest<PendingList>(base, path, { signal: own.signal });
      failures = 0;
      if (request === own && !outdated) publish({ ...next, failing: false });
    } catch {
      // The last known list stays until a later poll succeeds.
      if (request === own && ++failures === FAILED_POLLS) publish({ ...list, failing: true });
    }
    if (request !== own) return;
    request = null;
    if (outdated) void poll();
    else if (!document.hidden) timer = setTimeout(() => void poll(), PENDING_POLL_MS);
  };
  const onVisibility = () => { if (document.hidden) clearTimeout(timer); else void poll(); };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) { document.addEventListener("visibilitychange", onVisibility); void poll(); }
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        document.removeEventListener("visibilitychange", onVisibility);
        clearTimeout(timer); request?.abort(); request = null; list = NONE; failures = 0;
      };
    },
    snapshot: () => list,
    /** Reads again after a decision; an answer already on its way may predate it. */
    refresh(decidedId?: string) {
      if (decidedId) publish({ ...list, proposals: list.proposals.filter(item => item.id !== decidedId) });
      outdated = true;
      void poll();
    },
  };
}

const polls = new Map<string, ReturnType<typeof createPendingPoll>>();
function pendingPoll(base: string, designId: string | null) {
  const key = `${base} ${designId ?? ""}`;
  const existing = polls.get(key);
  if (existing) return existing;
  const created = createPendingPoll(base, designId);
  polls.set(key, created);
  return created;
}

/** External agents' undecided proposals and session grants: for one design, or for all with `null`. */
export function usePendingProposals(designId: string | null) {
  const { base } = useAgentKitAppCache();
  const poll = useMemo(() => pendingPoll(base, designId), [base, designId]);
  return { ...useSyncExternalStore(poll.subscribe, poll.snapshot), refresh: poll.refresh };
}
