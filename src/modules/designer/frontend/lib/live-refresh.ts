import type { DesignerDesignSummary } from "../../../../sdks";

/** Mirrors `DesignEvent` in `backend/design-events.ts`. */
export interface DesignerLiveEvent {
  type:
    | "design.created"
    | "design.changed"
    | "design.renamed"
    | "design.deleted";
  designId: string;
  revision: number | null;
}

export interface LiveRefreshHost {
  selectedDesignId(): string | null;
  /** Resolves once this tab has no command in flight or queued for the design. */
  settled(designId: string): Promise<void>;
  /** True when this tab's own acknowledged command produced the revision. */
  isOwnRevision(designId: string, revision: number): boolean;
  /** Reload the design list; null when a newer list request replaced this one. */
  syncDesigns(): Promise<DesignerDesignSummary[] | null>;
  /**
   * Bring the open design to at least this revision; no request when it is
   * there. False when an unfinished interaction still needs what is on screen.
   */
  syncDesign(designId: string, revision: number): Promise<boolean>;
  /** The designs no longer exist. */
  onDeleted(isDeleted: (designId: string) => boolean): void;
}

export interface LiveRefresh {
  event(event: DesignerLiveEvent): void;
  /** A change learned from elsewhere (an assistant receipt). */
  changed(designId: string, revision: number | undefined): void;
  /** Events may have been missed: compare against the design list. */
  resync(): void;
  dispose(): void;
}

const COALESCE_MS = 150;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/**
 * Turns change notifications into refreshes: bursts are coalesced, one pass
 * runs at a time, and whatever arrives during a pass runs in the next one.
 */
export function createLiveRefresh(host: LiveRefreshHost): LiveRefresh {
  let changes = new Map<string, Set<number>>();
  let deleted = new Set<string>();
  let listStale = false;
  let resync = false;
  /** The open design's refresh, waiting for the user's interaction to end. */
  let held: { designId: string; revision: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let disposed = false;
  let retrying = false;
  let retryMs = RETRY_MIN_MS;

  const schedule = (delay: number): void => {
    if (disposed || running || timer) return;
    timer = setTimeout(() => {
      timer = null;
      retrying = false;
      void run();
    }, delay);
  };
  /** New information does not wait out a retry delay. */
  const notify = (): void => {
    if (retrying && timer) {
      clearTimeout(timer);
      timer = null;
      retrying = false;
    }
    schedule(COALESCE_MS);
  };

  const pending = (): boolean =>
    resync ||
    listStale ||
    changes.size > 0 ||
    deleted.size > 0 ||
    held !== null;

  const run = async (): Promise<void> => {
    running = true;
    let delay = COALESCE_MS;
    try {
      await pass();
      retryMs = RETRY_MIN_MS;
    } catch {
      // The batch is gone, so recover the same way as after a lost stream.
      resync = true;
      retrying = true;
      delay = retryMs;
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    } finally {
      running = false;
      if (pending()) schedule(delay);
    }
  };

  const pass = async (): Promise<void> => {
    const batch = { changes, deleted, listStale, resync };
    changes = new Map();
    deleted = new Set();
    listStale = false;
    resync = false;

    const targets = new Map<string, number>();
    for (const [designId, revisions] of batch.changes) {
      if (batch.deleted.has(designId)) continue;
      // An echo can beat the command's own response, so ownership is only known once it settles.
      await host.settled(designId);
      const foreign = [...revisions].filter(
        (revision) => !host.isOwnRevision(designId, revision),
      );
      if (foreign.length > 0) targets.set(designId, Math.max(...foreign));
    }
    if (disposed) return;
    if (batch.deleted.size > 0) host.onDeleted((id) => batch.deleted.has(id));

    if (batch.resync) {
      const designs = await host.syncDesigns();
      if (disposed) return;
      if (!designs) throw new Error("Design list superseded");
      const heads = new Map(designs.map((d) => [d.id, d.revision]));
      host.onDeleted((id) => !heads.has(id));
      const open = host.selectedDesignId();
      const head = open ? heads.get(open) : undefined;
      if (open && head !== undefined)
        targets.set(open, Math.max(head, targets.get(open) ?? 0));
    }

    const open = host.selectedDesignId();
    const waiting =
      held?.designId === open && !batch.deleted.has(held.designId)
        ? held
        : null;
    held = null;
    const target = Math.max(
      (open ? targets.get(open) : undefined) ?? -1,
      waiting?.revision ?? -1,
    );
    if (open && target >= 0 && !(await host.syncDesign(open, target)))
      held = { designId: open, revision: target };
    if (disposed || batch.resync) return;
    if (batch.listStale || batch.deleted.size > 0 || targets.size > 0)
      await host.syncDesigns();
  };

  const addChange = (designId: string, revision: number): void => {
    const revisions = changes.get(designId) ?? new Set();
    changes.set(designId, revisions.add(revision));
  };

  return {
    event(event) {
      if (event.type === "design.deleted") deleted.add(event.designId);
      else if (event.type === "design.changed" && event.revision !== null)
        addChange(event.designId, event.revision);
      else listStale = true;
      notify();
    },
    changed(designId, revision) {
      if (revision === undefined) resync = true;
      else addChange(designId, revision);
      notify();
    },
    resync() {
      resync = true;
      notify();
    },
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
    },
  };
}
