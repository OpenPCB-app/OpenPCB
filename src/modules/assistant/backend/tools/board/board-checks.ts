import type { DesignerPcbProjection, DesignerSDK, DrcAnchor, DrcReport, DrcViolation } from "../../../../../sdks/designer";
import { boxesOverlap, GONE_NET, listed, mm, xy, type BoardModel, type Box } from "./board-model";
import { byReference } from "./schematic-model";

export const SEVERITY_ORDER = ["error", "warning", "info"];
/** A board that takes longer than this is checked only when the agent asks for it. */
const AUTOMATIC_DRC_LIMIT_MS = 8_000;
const KEPT_REPORTS = 4;

interface CheckedBoard { report: DrcReport; elapsedMs: number }
const reports = new Map<string, Map<number, CheckedBoard>>();

function remember(designId: string, revision: number, checked: CheckedBoard): CheckedBoard {
  const known = reports.get(designId) ?? new Map<number, CheckedBoard>();
  known.set(revision, checked);
  for (const old of [...known.keys()].sort((a, b) => a - b).slice(0, -KEPT_REPORTS)) known.delete(old);
  reports.set(designId, known);
  return checked;
}

/** Runs the real engine, or returns the report of the same revision. */
export async function checkBoard(designer: DesignerSDK, designId: string, revision?: number): Promise<DrcReport | null> {
  const known = revision === undefined ? undefined : reports.get(designId)?.get(revision);
  if (known) return known.report;
  const started = performance.now();
  const report = await designer.runDrc(designId);
  return report && remember(designId, report.revision, { report, elapsedMs: performance.now() - started }).report;
}

/** False once this board has shown that a check after every edit would make the agent wait. */
export function checksAreQuick(designId: string): boolean {
  const last = [...(reports.get(designId)?.values() ?? [])].at(-1);
  return !last || last.elapsedMs <= AUTOMATIC_DRC_LIMIT_MS;
}

/** What an anchor is, in the words the other tools accept. */
export function describeAnchor(board: BoardModel, anchor: DrcAnchor): string {
  const { pcb } = board;
  const net = (netId: string | null | undefined) => netId ? ` (${board.netName(netId)})` : "";
  switch (anchor.kind) {
    case "pad": return anchor.padNumber === "" ? `a hole of ${board.ref(anchor.placementId)}` : `pad ${board.ref(anchor.placementId)}.${anchor.padNumber}${net(pcb.padNets?.[`${anchor.placementId}|${anchor.padNumber}`])}`;
    case "trace": case "segment": {
      const trace = pcb.traces.find((item) => item.id === anchor.traceId);
      return trace ? `track ${trace.id}${net(trace.netId)} ${trace.layer} ${mm(trace.widthMm)} mm` : "the new track";
    }
    case "via": {
      const via = pcb.vias.find((item) => item.id === anchor.viaId);
      return via ? `via ${via.id}${net(via.netId)}` : "the new via";
    }
    case "placement": return `component ${board.ref(anchor.placementId)}`;
    case "net": return board.pcb.netNames[anchor.netId] ? `net ${board.netName(anchor.netId)}` : GONE_NET;
    case "zone": return `zone ${anchor.zoneId}${net(pcb.zones.find((item) => item.id === anchor.zoneId)?.netId)}`;
    case "keepout": return `keepout ${anchor.keepoutId}`;
    case "freePad": return `free pad ${anchor.freePadId}${net(pcb.freePads.find((item) => item.id === anchor.freePadId)?.netId)}`;
    case "freeHole": return `hole ${anchor.freeHoleId}`;
    case "diffPair": return `pair ${board.netName(anchor.pNetId)} / ${board.netName(anchor.nNetId)}`;
    case "lengthGroup": return `length group ${pcb.board.lengthMatchGroups?.find((item) => item.id === anchor.groupId)?.name ?? anchor.groupId}`;
    case "rule": {
      const pair = pcb.board.diffPairs?.find((item) => anchor.ruleId === `diffPair:${item.id}`);
      return pair ? `pair ${pair.name}` : `rule ${pcb.board.drcRules?.find((item) => item.id === anchor.ruleId)?.name ?? anchor.ruleId}`;
    }
    case "overlayShape": return `drawing ${anchor.shapeId}`;
    case "overlayText": return `text ${anchor.textId}`;
    case "boardEdge": return "board edge";
  }
}

export function violationRow(board: BoardModel, violation: DrcViolation): Record<string, unknown> {
  return {
    id: violation.id, rule: violation.code, severity: violation.severity,
    ...(violation.locationMm ? { at_mm: xy(violation.locationMm) } : {}),
    ...(violation.layer ? { layer: layerOf(violation) } : {}),
    between: violation.anchors.map((anchor) => describeAnchor(board, anchor)),
    ...(violation.code === "UNCONNECTED_NET" ? { not_joined: listed(openConnections(board, violation).map((item) => `${endpointName(board, item.from)} - ${endpointName(board, item.to)}`), MAX_CONNECTIONS) } : {}),
    ...(violation.measuredMm === undefined ? {} : { measured_mm: mm(violation.measuredMm) }),
    ...(violation.requiredMm === undefined ? {} : { required_mm: mm(violation.requiredMm) }),
    message: violation.code === "NET_ORPHANED_COPPER" ? `This copper belongs to ${GONE_NET}. With pcb_edit_copper give it another net (net in change_tracks and change_vias), or remove it.` : violation.message,
    ...(violation.waived ? { waived: true } : {}),
  };
}

/** The engine marks print, mask and courtyards with the copper layer of their side. */
function layerOf({ code, layer }: DrcViolation): string {
  const kind = code.includes("SILK") ? "SilkS" : code.startsWith("MASK_") || code.startsWith("FAB_MASK_") ? "Mask" : code.startsWith("COURTYARD_") ? "CrtYd" : null;
  return kind ? `${layer!.split(".")[0]}.${kind}` : layer!;
}

/** The missing connections behind an UNCONNECTED_NET finding, which names only the net. */
function openConnections(board: BoardModel, { code, anchors }: DrcViolation): DesignerPcbProjection["ratsnest"] {
  if (code !== "UNCONNECTED_NET") return [];
  return board.pcb.ratsnest.filter((item) => anchors.some((anchor) => anchor.kind === "net" && anchor.netId === item.netId));
}

/** Rules about the openings in the solder mask, which come from the pads of a footprint and the mask expansion of the board. */
const MASK_RULES = ["FAB_MASK_BRIDGE", "MASK_BRIDGE", "MASK_SLIVER", "FAB_MASK_TO_COPPER"] as const satisfies Array<DrcViolation["code"]>;
/** Rules about the shape of a footprint alone. A layout decides neither the pads nor the drawing of a library part. */
const FOOTPRINT_RULES = new Set<DrcViolation["code"]>([...MASK_RULES, "FAB_SILK_WIDTH", "FAB_SILK_CLEARANCE", "SILK_TO_MASK_CLEARANCE", "FAB_CLEARANCE", "FAB_DRILL", "FAB_PAD", "FAB_ANNULAR_RING", "FAB_HOLE_TO_HOLE"]);

/** The component whose own footprint causes the finding; null when the layout has a part in it, and for every error. */
function causedByFootprint({ code, severity, anchors, message, waived }: DrcViolation): string | null {
  const [first] = anchors;
  if (waived || severity === "error" || !FOOTPRINT_RULES.has(code) || !first || (first.kind !== "pad" && first.kind !== "placement")) return null;
  // The printed name has the same anchor as the drawing of the footprint, but pcb_place can move it.
  if (message.startsWith("Silkscreen text of ")) return null;
  return anchors.every((anchor) => (anchor.kind === "pad" || anchor.kind === "placement") && anchor.placementId === first.placementId) ? first.placementId : null;
}

/** Findings of the layout, and those that lie inside one library footprint: there a new layout changes nothing. */
export function splitFindings(violations: readonly DrcViolation[]): { layout: DrcViolation[]; footprints: DrcViolation[] } {
  const footprints = violations.filter((item) => causedByFootprint(item) !== null);
  const inside = new Set(footprints);
  return { layout: violations.filter((item) => !inside.has(item)), footprints };
}

/** What ends findings inside footprints. */
export function footprintNote(violations: readonly DrcViolation[]): string {
  const isMask = violations.some(({ code }) => (MASK_RULES as readonly string[]).includes(code));
  return `These warnings come from the library footprint itself. No change of the layout ends them, only another footprint in the library.${isMask ? " Those about the solder mask also depend on mask_expansion_mm (pcb_set_board): less leaves more mask between the pads." : ""}`;
}

/** One row per rule and footprint. */
export function footprintFindings(board: BoardModel, violations: readonly DrcViolation[]): Array<Record<string, unknown>> {
  const groups = new Map<string, { rule: string; footprint: string; items: DrcViolation[]; refs: Set<string> }>();
  for (const item of violations) {
    const placement = board.pcb.placements.find(({ id }) => id === causedByFootprint(item))!;
    const key = JSON.stringify([item.code, placement.footprint.name]);
    const group = groups.get(key) ?? { rule: item.code, footprint: placement.footprint.name, items: [], refs: new Set<string>() };
    group.items.push(item);
    group.refs.add(placement.reference);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.items.length - a.items.length).map(({ rule, footprint, items, refs }) => {
    const [worst] = [...items].sort((a, b) => (a.measuredMm ?? 0) - (a.requiredMm ?? 0) - ((b.measuredMm ?? 0) - (b.requiredMm ?? 0)));
    return { rule, footprint, refs: listed([...refs].sort(byReference), MAX_CONNECTIONS), count: items.length,
      ...(worst!.measuredMm === undefined ? {} : { worst_mm: mm(worst!.measuredMm) }), ...(worst!.requiredMm === undefined ? {} : { required_mm: mm(worst!.requiredMm) }) };
  });
}

export function violationNets(board: BoardModel, violation: DrcViolation): Set<string> {
  const { pcb } = board;
  const ids = violation.anchors.flatMap((anchor): Array<string | null | undefined> => {
    switch (anchor.kind) {
      case "net": return [anchor.netId];
      case "pad": return [pcb.padNets?.[`${anchor.placementId}|${anchor.padNumber}`]];
      case "trace": case "segment": return [pcb.traces.find((item) => item.id === anchor.traceId)?.netId];
      case "via": return [pcb.vias.find((item) => item.id === anchor.viaId)?.netId];
      case "zone": return [pcb.zones.find((item) => item.id === anchor.zoneId)?.netId];
      case "freePad": return [pcb.freePads.find((item) => item.id === anchor.freePadId)?.netId];
      case "diffPair": return [anchor.pNetId, anchor.nNetId];
      default: return [];
    }
  });
  return new Set(ids.filter((id): id is string => Boolean(id)));
}

export function violationRefs(board: BoardModel, violation: DrcViolation): Set<string> {
  const ends = openConnections(board, violation).flatMap((item) => [item.from, item.to]);
  return new Set([...violation.anchors, ...ends].flatMap((item) => (item.kind === "pad" || item.kind === "placement") ? [board.ref(item.placementId).toLowerCase()] : []));
}

export function isInside(violation: DrcViolation, area: Box): boolean {
  const at = violation.locationMm;
  return at !== undefined && boxesOverlap({ minX: at.x, minY: at.y, maxX: at.x, maxY: at.y }, area, 1e-6);
}

export function byRelevance(violations: readonly DrcViolation[]): DrcViolation[] {
  const rank = (item: DrcViolation) => (item.waived ? SEVERITY_ORDER.length : 0) + SEVERITY_ORDER.indexOf(item.severity);
  return [...violations].sort((a, b) => rank(a) - rank(b));
}

export function countByRule(violations: ReadonlyArray<{ code: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { code } of violations) counts[code] = (counts[code] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([, a], [, b]) => b - a));
}

const MAX_NEW_FINDINGS = 12;

/**
 * The findings of `after` that `before` did not have. A finding is the same if the same objects break the
 * same rule: its id also holds the position, so a moved part would bring back every finding it had as new.
 */
export function newFindings(before: DrcReport, after: DrcReport): DrcViolation[] {
  const active = (report: DrcReport) => report.violations.filter((item) => !item.waived);
  return byRelevance(without(active(after), active(before)));
}

/**
 * What an edit that the commit gate does not judge must not add: errors, but not open connections, which
 * the result lists. An error the user waived is not new: its waiver holds for one position and ends when the parts move.
 */
export function newErrors(before: DrcReport, after: DrcReport): DrcViolation[] {
  return without(after.violations.filter((item) => !item.waived), before.violations).filter((item) => item.severity === "error" && item.code !== "UNCONNECTED_NET");
}

/** What an edit did to the check result. */
export function drcDelta(before: DrcReport, after: DrcReport, board: BoardModel): Record<string, unknown> {
  const { layout: added, footprints } = splitFindings(newFindings(before, after));
  const fixed = newFindings(after, before);
  const waiversEnded = added.length - without(added, before.violations.filter((item) => item.waived)).length;
  return {
    errors: after.summary.errors, warnings: after.summary.warnings,
    errors_before: before.summary.errors, warnings_before: before.summary.warnings,
    new_count: added.length, fixed_count: fixed.length,
    ...(added.length ? { new_findings: added.slice(0, MAX_NEW_FINDINGS).map((item) => violationRow(board, item)) } : {}),
    ...(added.length > MAX_NEW_FINDINGS ? { more_new_findings: countByRule(added.slice(MAX_NEW_FINDINGS)) } : {}),
    ...(waiversEnded ? { waivers_ended: `${waiversEnded} of the new findings the user had waived where they were before. A waiver holds for one position.` } : {}),
    ...(footprints.length ? { new_inside_footprints: footprintFindings(board, footprints) } : {}),
    ...(fixed.length ? { fixed_by_rule: countByRule(fixed) } : {}),
  };
}

/** `findings` less one for each of the same kind in `others`. */
function without(findings: readonly DrcViolation[], others: readonly DrcViolation[]): DrcViolation[] {
  const kindOf = (item: DrcViolation) => `${item.code} ${item.anchors.map((anchor) => JSON.stringify(anchor)).sort().join(" ")}`;
  const left = new Map<string, number>();
  for (const kind of others.map(kindOf)) left.set(kind, (left.get(kind) ?? 0) + 1);
  return findings.filter((item) => {
    const kind = kindOf(item);
    const count = left.get(kind) ?? 0;
    if (count) left.set(kind, count - 1);
    return !count;
  });
}

const MAX_CONNECTIONS = 20;

/** Open connections by net, with both ends, so the next routing call can name them. */
export function connectionDelta(before: BoardModel, after: BoardModel): Record<string, unknown> {
  const count = (board: BoardModel) => {
    const nets = new Map<string, number>();
    for (const { netId } of board.pcb.ratsnest) nets.set(netId, (nets.get(netId) ?? 0) + 1);
    return nets;
  };
  const was = count(before);
  const is = count(after);
  const changed = [...new Set([...was.keys(), ...is.keys()])].map((netId) => ({ net: after.netName(netId) ?? netId, before: was.get(netId) ?? 0, now: is.get(netId) ?? 0 }))
    .filter((item) => item.before !== item.now);
  return {
    open: after.pcb.ratsnest.length, open_before: before.pcb.ratsnest.length,
    ...(changed.length ? { changed_nets: changed.slice(0, MAX_CONNECTIONS) } : {}),
    ...(changed.length > MAX_CONNECTIONS ? { more_changed_nets: changed.length - MAX_CONNECTIONS } : {}),
  };
}

export function endpointName(board: BoardModel, end: DesignerPcbProjection["ratsnest"][number]["from"]): string {
  return end.kind === "pad" ? `${board.ref(end.placementId)}.${end.padNumber}` : `pad:${end.freePadId}`;
}
