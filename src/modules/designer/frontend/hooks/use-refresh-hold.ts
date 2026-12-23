import { useEffect, useRef } from "react";
import { useContextMenuStore } from "../../../../shared/frontend/context-menu";
import type { DesignerWorkspaceActions } from "./useDesignerWorkspace";

/**
 * Keeps an editor's geometry in place while `isInteracting` says a gesture or
 * tool session started on it is unfinished. The answer is read from the
 * editor's own state each time it is needed, so it ends with that state. An
 * open canvas menu counts: its items act on what was under the pointer.
 */
export function useRefreshHold(
  registerInteraction: DesignerWorkspaceActions["registerInteraction"] | undefined,
  menuOwnerId: string,
  isInteracting: () => boolean,
): void {
  const latest = useRef(isInteracting);
  latest.current = isInteracting;
  useEffect(
    () =>
      registerInteraction?.(() => {
        const menu = useContextMenuStore.getState();
        return (
          latest.current() || (menu.open && menu.ownerId === menuOwnerId)
        );
      }),
    [registerInteraction, menuOwnerId],
  );
}
