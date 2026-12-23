import { useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Badge } from "../../../../shared/frontend/ui/badge";
import { Button } from "../../../../shared/frontend/ui/button";
import { PanelSectionHeader } from "../../../../shared/frontend/ui/panel-section-header";
import { cn } from "@/lib/utils";
import { projectProposal } from "../agentkit-projections";
import { useAssistantAvailability } from "../hooks/useAssistantAvailability";
import { usePendingApprovals, type ApprovalChange } from "../hooks/usePendingApprovals";
import { usePendingProposals } from "../hooks/usePendingProposals";
import { relativeTime } from "./chat-format";
import { GenericProposalCard } from "./GenericProposalCard";
import { ProposalActionsProvider, useProposalActions } from "./ProposalActions";

/** A decision disables or removes the button that had the focus; it goes to the card, else to the list, else to the announcement. */
function useFocusAfterDecision(deciding: boolean) {
  const list = useRef<HTMLElement>(null);
  const status = useRef<HTMLDivElement>(null);
  const decided = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (deciding) { decided.current = active && list.current?.contains(active) ? active.closest("li") : null; return; }
    const card = decided.current;
    decided.current = null;
    if (card && (!active || active === document.body || active.matches(":disabled"))) (card.isConnected ? card : (list.current ?? status.current))?.focus();
  }, [deciding]);
  return { list, status };
}

/** External agents' proposals waiting for the user, for one design or, with `null`, for all of them. */
export function PendingApprovals({ designId, onDesignChanged, className }: {
  designId: string | null;
  onDesignChanged?: (change: ApprovalChange) => void;
  className?: string;
}): ReactElement {
  const { items, waitingCount, actions, deciding, announcement, failing, unmetNote, isUnmet, dismiss, grants, withdraw } = usePendingApprovals(designId, onDesignChanged);
  const [collapsed, setCollapsed] = useState(false);
  const { list, status } = useFocusAfterDecision(deciding);
  // An assistant that is down explains itself.
  const unread = useAssistantAvailability()?.available !== false && failing;
  const title = waitingCount ? "Waiting for your approval" : "Changes from external clients";
  return (
    <ProposalActionsProvider value={actions}>
      <div ref={status} role="status" tabIndex={-1} className="sr-only"><span key={announcement.key}>{announcement.text}</span></div>
      {items.length || grants.length || unread ? (
        <section ref={list} tabIndex={-1} aria-label={title} className={cn("max-h-[50%] overflow-y-auto border-b border-border bg-surface-panel text-text", collapsed ? "shrink-0" : "min-h-16", className)}>
          <PanelSectionHeader title={title} count={waitingCount || undefined} collapsed={collapsed} onToggle={() => setCollapsed(value => !value)} className="sticky top-0 z-10 border-t-0" />
          {collapsed ? null : (
            <ul className="space-y-3 p-2.5">
              {unread ? <li className="text-xs text-status-warning">OpenPCB cannot read the changes waiting for your approval right now. It keeps trying.</li> : null}
              {items.map(item => {
                const proposal = projectProposal({ ...item, outcome: undefined }, item);
                const note = unmetNote(item.id);
                return (
                  <li key={item.id} tabIndex={-1} className="space-y-1">
                    <ActionRow label={isUnmet(item.id) || (item.status === "approved" && proposal.blocked) ? "Dismiss" : null} guarded onAction={() => dismiss(item.id)}>
                      {[item.source ?? "Deleted chat", designId === null ? item.designName : null, relativeTime(item.createdAt)].filter(Boolean).join(" · ")}
                    </ActionRow>
                    {note ? <p className="text-xs text-status-warning">{note}</p> : null}
                    <GenericProposalCard proposal={proposal} compact />
                  </li>
                );
              })}
              {grants.map(grant => (
                <li key={`${grant.chatId}:${grant.key}`}>
                  <ActionRow label="Revoke" onAction={() => withdraw(grant)}>{grant.source ?? "External client"} may use {grant.toolName} without asking this session.</ActionRow>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </ProposalActionsProvider>
  );
}

function ActionRow({ label, guarded, onAction, children }: { label: string | null; guarded?: boolean; onAction(): Promise<void>; children: ReactNode }): ReactElement {
  const [error, setError] = useState<string | null>(null);
  const busy = useProposalActions()?.busy;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
      <span className="min-w-0 flex-1 break-words">{children}</span>
      {label ? <Button size="sm" disabled={guarded && busy} onClick={() => void onAction().then(() => setError(null), cause => setError(cause instanceof Error ? cause.message : String(cause)))}>{label}</Button> : null}
      {error ? <span role="alert" className="w-full text-status-danger">{error}</span> : null}
    </div>
  );
}

/** Count of proposals waiting on the design, for the control that opens the assistant. */
export function PendingApprovalsBadge({ designId }: { designId: string }): ReactElement | null {
  const { length } = usePendingProposals(designId).proposals;
  return length ? <Badge tone="warning">{length}<span className="sr-only"> waiting for your approval</span></Badge> : null;
}
