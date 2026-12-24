import type { DrcStaleReason } from "../../../../sdks/designer";

interface ReportIdentity {
  designId: string;
  revision: number;
  /** Set by the backend on a stored DRC report that is out of date. */
  staleReason?: DrcStaleReason;
}

export type ValidationReportState =
  | "missing"
  | "previous"
  | "stale"
  | "unknown-revision"
  | "current";

export function validationReportState(params: {
  report: ReportIdentity | null;
  designId: string | null;
  revision: number | null;
  previous: boolean;
}): ValidationReportState {
  const { report, designId, revision, previous } = params;
  if (!report || !designId || report.designId !== designId) return "missing";
  if (revision === null) return "unknown-revision";
  if (report.revision < revision || report.staleReason) return "stale";
  return previous ? "previous" : "current";
}

const STALE_TEXT: Record<DrcStaleReason, string> = {
  revision: "the design changed",
  "legacy-result": "it is from an older version of OpenPCB",
  "engine-changed": "the DRC checks changed with this version of OpenPCB",
  "content-changed": "the design changed",
  "options-changed": "the DRC settings changed",
  "library-changed": "a footprint in the library changed",
};

export function validationReportNotice(
  kind: "ERC" | "DRC",
  state: ValidationReportState,
  staleReason: DrcStaleReason = "revision",
): string | null {
  if (state === "stale") {
    return `Previous ${kind} report: ${STALE_TEXT[staleReason]}. Re-run ${kind}.`;
  }
  if (state === "previous") {
    return `Showing the previous ${kind} report, not the latest run's result.`;
  }
  if (state === "unknown-revision") {
    return `Previous ${kind} report: the current design revision is unavailable.`;
  }
  return null;
}
