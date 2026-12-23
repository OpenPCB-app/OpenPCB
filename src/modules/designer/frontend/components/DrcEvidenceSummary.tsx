import type { ReactElement } from "react";
import type { DrcRunEvidence, PcbNetClass } from "../../../../sdks";
import { uncheckedElectrical } from "../../../../shared/drc/unchecked-electrical";

/** What this run could not judge. Stays in view: it is not a finding, but it is not a pass. */
export function DrcLimitations({
  evidence,
  netClasses,
}: {
  evidence: DrcRunEvidence | undefined;
  /** The board's classes; absent while the board is still loading. */
  netClasses?: readonly PcbNetClass[] | undefined;
}): ReactElement | null {
  const limitations = evidence?.limitations ?? [];
  const unchecked = netClasses ? uncheckedElectrical(netClasses) : null;
  if (limitations.length === 0 && !unchecked) return null;
  return (
    <ul
      className="space-y-1 border-b border-border px-2 py-1 text-2xs text-status-warning"
      aria-label="Not checked"
    >
      {limitations.map((limitation, index) => (
        <li key={`${limitation.code}:${index}`}>
          Not checked: {limitation.message}
        </li>
      ))}
      {unchecked ? (
        <li className="text-text-secondary">
          {unchecked} Set it for a net class under Edit rules.
        </li>
      ) : null}
    </ul>
  );
}

/** Closing note under the findings: what a pass means, and how the run was made. */
export function DrcEvidenceSummary({
  evidence,
}: {
  evidence: DrcRunEvidence | undefined;
}): ReactElement {
  const off = evidence
    ? evidence.ignoredRuleClasses.length + evidence.ignoredRuleCodes.length
    : 0;
  return (
    <div className="px-2 py-1.5 text-2xs text-text-tertiary">
      <p>
        This does not certify board manufacturability or electrical correctness.
      </p>
      <details className="mt-1">
        <summary className="cursor-pointer hover:text-text-strong">
          About this check
          {off > 0 ? ` · ${off} ${off === 1 ? "rule" : "rules"} turned off` : ""}
        </summary>
        <div className="space-y-1 pt-1">
          {evidence ? (
            <>
              <p>Batch execution: {evidence.executedStages.length} stages ran.</p>
              <p>
                Requested ignored classes: {evidence.ignoredRuleClasses.length}
                {evidence.ignoredRuleClasses.length > 0
                  ? ` (${evidence.ignoredRuleClasses.join(", ")})`
                  : ""}
                . Ignored codes: {evidence.ignoredRuleCodes.length}
                {evidence.ignoredRuleCodes.length > 0
                  ? ` (${evidence.ignoredRuleCodes.join(", ")})`
                  : ""}
                . Requested waiver IDs: {evidence.waivedIds.length}.
              </p>
              <p>
                Requested filters and waivers cannot suppress safety-critical
                findings.
              </p>
              {Object.keys(evidence.severityOverrides).length > 0 ? (
                <p>
                  Requested severity overrides:{" "}
                  {Object.entries(evidence.severityOverrides)
                    .map(([code, severity]) => `${code}: ${severity}`)
                    .join(", ")}
                  .
                </p>
              ) : null}
            </>
          ) : (
            <p>Execution evidence unavailable for this report.</p>
          )}
          <p>
            Stage execution does not establish full geometry or standards
            coverage.
          </p>
        </div>
      </details>
    </div>
  );
}
