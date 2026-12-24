import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { CoreBackendModuleContext } from "../../../../core/contracts/modules/backend-module";
import type {
  DesignerPcbProjection,
  DesignerStoredDrcState,
} from "../../../../sdks/designer";
import { getDrcGateEvidence } from "../drc-results";
import { drcStaleReason } from "./freshness";

/** What the last stored DRC run says about `pcb`; a check that did not finish is not a pass. */
export async function readStoredDrcState(
  ctx: CoreBackendModuleContext,
  pcb: DesignerPcbProjection,
): Promise<DesignerStoredDrcState> {
  const { db } = ctx.db as unknown as {
    db: BetterSQLite3Database<Record<string, unknown>>;
  };
  const stored = getDrcGateEvidence(db, pcb.designId);
  if (!stored) return { state: "not_run" };
  const { provenance, ...evidence } = stored;
  if (await drcStaleReason(ctx, stored, pcb)) {
    return { state: "stale", ...evidence };
  }
  const isClean = evidence.errors === 0 && evidence.unchecked === 0;
  return { state: isClean ? "passed" : "failed", ...evidence };
}
