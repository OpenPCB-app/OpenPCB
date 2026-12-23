// A part pad with no net that a named net's copper touches (contract 13 §4.6).
//
// Unassigned copper is judged as an extension of the one net it touches, which
// is right for a loose trace or a test pad. On a numbered pad of a placed part
// it would hide a mistake: an exposed pad the symbol has no pin for, or a wrong
// pin map. The tier stays, and this says what it did.

import type { LegalityContext } from "../drc-context";
import type { DrcViolationDraft } from "../types";

/** One draft per pad address and net. */
export function unassignedPadDrafts(ctx: LegalityContext): DrcViolationDraft[] {
  const out: DrcViolationDraft[] = [];
  for (const component of ctx.effectiveNets.components) {
    // Copper that joins two or more nets is a short circuit and is reported as
    // one; a second row about the same pad would add nothing.
    if (component.labels.length !== 1) continue;
    const netId = component.labels[0]!;
    for (const item of component.nullMembers) {
      if (!("ring" in item) || item.anchor.kind !== "pad") continue;
      const { placementId, padNumber } = item.anchor;
      // A pad without a number has no pin to miss, and unplated copper is
      // mechanical.
      if (padNumber.trim() === "" || !item.plated) continue;
      const reference =
        ctx.placements.find((p) => p.id === placementId)?.reference ??
        placementId;
      out.push({
        code: "PAD_NET_UNASSIGNED_CONTACT",
        message: `Net "${ctx.netNames[netId] ?? netId}" touches pad ${padNumber} of ${reference}, which has no net — check that the symbol has a pin for this pad`,
        anchors: [item.anchor, { kind: "net", netId }],
        locationMm: item.center,
      });
    }
  }
  return out;
}
