import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
export interface ProposalActions {
  busy: boolean;
  apply(proposalId: string): Promise<void>;
  reject(proposalId: string): Promise<void>;
  allow(proposalId: string): Promise<void>;
  revoke(proposalId: string): Promise<void>;
  isAllowed(proposalId: string): boolean;
}

export const CLICK_GUARD_MS = 500;
/** Call the second value when content moves: a decision button may land under a pointer that is mid double-click. */
export function useClickGuard(): [guarded: boolean, guard: () => void] {
  const [guarded, setGuarded] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const guard = useCallback(() => {
    clearTimeout(timer.current);
    setGuarded(true);
    timer.current = setTimeout(() => setGuarded(false), CLICK_GUARD_MS);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [guarded, guard];
}

interface GuardedProposalActions extends ProposalActions { guardClicks(): void }
const Context = createContext<GuardedProposalActions | null>(null);
export function ProposalActionsProvider({ value, children }: { value: ProposalActions; children: ReactNode }) {
  const [guarded, guardClicks] = useClickGuard();
  const actions = useMemo(() => ({ ...value, busy: value.busy || guarded, guardClicks }), [value, guarded, guardClicks]);
  return <Context.Provider value={actions}>{children}</Context.Provider>;
}
export function useProposalActions() { return useContext(Context); }
