import { useCallback, useEffect, useRef } from "react";
import { subscribeLiveEvents } from "../../../../shared/frontend/live-events/live-events";
import {
  createLiveRefresh,
  type DesignerLiveEvent,
  type LiveRefresh,
} from "../lib/live-refresh";
import type { DesignerWorkspaceActions } from "./useDesignerWorkspace";

export interface UseDesignerEventsParams {
  backendURL?: string | null;
  moduleId: string;
  selectedDesignId: string | null;
  actions: Pick<
    DesignerWorkspaceActions,
    "syncDesigns" | "syncDesign" | "settled" | "isOwnRevision"
  >;
  onDeleted(isDeleted: (designId: string) => boolean): void;
}

/**
 * Keeps the design list and the open design current with changes made outside
 * this editor (`GET /events`). Returns a way to feed in a change learned from
 * elsewhere, so both sources share one coalesced refresh.
 */
export function useDesignerEvents(
  params: UseDesignerEventsParams,
): (designId?: string, revision?: number) => void {
  const { backendURL, moduleId } = params;
  const latest = useRef(params);
  latest.current = params;
  const live = useRef<LiveRefresh | null>(null);

  useEffect(() => {
    if (!backendURL) return;
    const refresh = createLiveRefresh({
      selectedDesignId: () => latest.current.selectedDesignId,
      settled: (id) => latest.current.actions.settled(id),
      isOwnRevision: (id, revision) =>
        latest.current.actions.isOwnRevision(id, revision),
      syncDesigns: () => latest.current.actions.syncDesigns(),
      syncDesign: (id, revision) =>
        latest.current.actions.syncDesign(id, revision),
      onDeleted: (isDeleted) => latest.current.onDeleted(isDeleted),
    });
    live.current = refresh;
    const unsubscribe =
      typeof EventSource === "undefined"
        ? undefined
        : subscribeLiveEvents(`${backendURL}/api/modules/${moduleId}/events`, {
            onEvent: (event) => refresh.event(event as DesignerLiveEvent),
            onOpen: () => refresh.resync(),
          });
    return () => {
      unsubscribe?.();
      refresh.dispose();
      live.current = null;
    };
  }, [backendURL, moduleId]);

  return useCallback((designId, revision) => {
    if (designId) live.current?.changed(designId, revision);
    else live.current?.resync();
  }, []);
}
