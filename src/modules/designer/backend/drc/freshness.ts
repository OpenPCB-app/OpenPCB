/**
 * Whether a stored DRC result still describes the design (H19 / OPENPCB-67
 * §3.5; contract 09 §4). The ONE comparison: whoever shows or relies on a
 * stored result asks here.
 */
import type {
  DesignerPcbProjection,
  DrcStaleReason,
} from "../../../../sdks/designer";
import type { CoreBackendModuleContext } from "../../../../core/contracts/modules/backend-module";
import type { DrcResultProvenance } from "../drc-results";
import { computeBoardContentDigest } from "../pcb/board-content-digest";
import {
  buildRawFootprintEntries,
  digestRawFootprintEntries,
} from "../pcb/raw-footprint-lookup";
import { currentDrcEngineVersion } from "../../../../shared/drc/engine-version";
import { computeDrcOptionsDigest } from "./run-digest";

export interface StoredDrcBasis {
  ranAtRevision: number;
  /** Null: a row no current binary stamped, so nothing can vouch for it. */
  provenance: DrcResultProvenance | null;
}

/** The reasons the row shows without loading the board. */
export function storedDrcStaleReason(
  { ranAtRevision, provenance }: StoredDrcBasis,
  revision: number,
): DrcStaleReason | null {
  if (ranAtRevision !== revision) return "revision";
  if (provenance === null) return "legacy-result";
  return provenance.engineVersion === currentDrcEngineVersion()
    ? null
    : "engine-changed";
}

/** The first reason, in §3.5 order, that the result is out of date, or null. */
export async function drcStaleReason(
  ctx: CoreBackendModuleContext,
  stored: StoredDrcBasis,
  projection: DesignerPcbProjection,
): Promise<DrcStaleReason | null> {
  const known = storedDrcStaleReason(stored, projection.revision);
  if (known !== null || stored.provenance === null) return known;
  const { contentDigest, optionsDigest, rawFootprintDigest } =
    stored.provenance;
  if (contentDigest !== computeBoardContentDigest(projection)) {
    return "content-changed";
  }
  if (optionsDigest !== computeDrcOptionsDigest(projection)) {
    return "options-changed";
  }
  const entries = await buildRawFootprintEntries(ctx, projection);
  return rawFootprintDigest === digestRawFootprintEntries(entries)
    ? null
    : "library-changed";
}
