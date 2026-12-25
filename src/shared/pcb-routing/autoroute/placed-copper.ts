import type {
  DesignerPcbProjection,
  DrcRuleCode,
  DrcViolation,
  PcbTrace,
  PcbVia,
} from "../../../sdks/designer";
import type { LegalityContext } from "../../drc/drc-context";
import { checkPendingCopper } from "../../drc/legality";
import { NM } from "./shape";
import type { AutorouteNeck } from "./types";

/** New copper of one pin pair (or of one pin's way into a zone). */
export interface PlacedCopper {
  netId: string;
  /** Keys of the pins the task was made for. */
  pins: ReadonlySet<string>;
  traces: PcbTrace[];
  vias: PcbVia[];
  /** The `traces` that are narrower than the rest. */
  necks: AutorouteNeck[];
  /** New copper of the net that this one ends on: it hangs without it. */
  needs: PlacedCopper[];
}

export function withCopper(
  projection: DesignerPcbProjection,
  placed: readonly PlacedCopper[],
): DesignerPcbProjection {
  return {
    ...projection,
    traces: [...projection.traces, ...placed.flatMap((p) => p.traces)],
    vias: [...projection.vias, ...placed.flatMap((p) => p.vias)],
  };
}

/** `placed` without the dropped ones and whatever hung on them. */
export function without(
  placed: readonly PlacedCopper[],
  dropped: ReadonlySet<PlacedCopper>,
): PlacedCopper[] {
  const gone = new Set(dropped);
  for (let before = -1; before !== gone.size; ) {
    before = gone.size;
    for (const p of placed) if (p.needs.some((n) => gone.has(n))) gone.add(p);
  }
  return placed.filter((p) => !gone.has(p));
}

/**
 * Everything the gate reports counts, not only what a commit would refuse,
 * except the findings the request brought on itself (`accepted`), and that a
 * neck is too narrow for the net's current: the result names those.
 */
export function gate(
  ctx: LegalityContext,
  placed: readonly PlacedCopper[],
  removed: ReadonlySet<string>,
  accepted: ReadonlySet<DrcRuleCode>,
): DrcViolation[] {
  const necks = new Set(placed.flatMap((p) => p.necks.map((n) => n.traceId)));
  return checkPendingCopper(
    ctx,
    {
      traces: placed.flatMap((p) => p.traces),
      vias: placed.flatMap((p) => p.vias),
    },
    { replaces: [...removed], ignoredRuleClasses: [], waivedIds: [] },
  ).filter(
    (v) =>
      !accepted.has(v.code) &&
      !(
        v.code === "TRACE_CURRENT_WIDTH" &&
        namedCopper(v).every((id) => necks.has(id))
      ),
  );
}

/** Ids of the tracks and vias a violation names. */
export function namedCopper(violation: DrcViolation): string[] {
  return violation.anchors.flatMap((a) =>
    a.kind === "trace" || a.kind === "segment"
      ? [a.traceId]
      : a.kind === "via"
        ? [a.viaId]
        : [],
  );
}

/** The fewest pieces to drop so that no violation is left, with their cause. */
export function refusedCopper(
  ctx: LegalityContext,
  placed: readonly PlacedCopper[],
  removed: ReadonlySet<string>,
  accepted: ReadonlySet<DrcRuleCode>,
): Map<PlacedCopper, DrcViolation[]> {
  const refused = new Map<PlacedCopper, DrcViolation[]>();
  if (placed.length === 0) return refused;
  const ownerOf = new Map<string, PlacedCopper>();
  for (const p of placed) {
    for (const item of [...p.traces, ...p.vias]) ownerOf.set(item.id, p);
  }
  let left = gate(ctx, placed, removed, accepted).map((violation) => ({
    violation,
    owners: new Set(
      namedCopper(violation).flatMap((id) => ownerOf.get(id) ?? []),
    ),
  }));
  while (left.length > 0) {
    const count = new Map<PlacedCopper, number>();
    for (const { owners } of left) {
      for (const o of owners) count.set(o, (count.get(o) ?? 0) + 1);
    }
    let worst: PlacedCopper | null = null;
    for (const [owner, n] of count) {
      if (!worst || n > count.get(worst)!) worst = owner;
    }
    if (!worst) {
      // A violation that names none of the new copper: none can be blamed, so
      // none may be kept.
      const violations = left.map((l) => l.violation);
      for (const p of placed) if (!refused.has(p)) refused.set(p, violations);
      return refused;
    }
    const blamed = worst;
    refused.set(
      blamed,
      left.filter((l) => l.owners.has(blamed)).map((l) => l.violation),
    );
    left = left.filter((l) => !l.owners.has(blamed));
  }
  return refused;
}

export function traceLengthMm(trace: PcbTrace): number {
  let nm = 0;
  for (let i = 1; i < trace.pointsNm.length; i += 1) {
    const a = trace.pointsNm[i - 1]!;
    const b = trace.pointsNm[i]!;
    nm += Math.hypot(a.x - b.x, a.y - b.y);
  }
  return nm / NM;
}
