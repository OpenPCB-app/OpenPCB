import type { PcbPointMm } from "../../../../../sdks/designer";
import { polygonInsideRegion, regionBoundaryDistancePoint, regionBoundaryDistanceRing, regionContainsPoint } from "../../../../../shared/pcb-geometry/board-region";
import { convexHull } from "../../../../../shared/pcb-geometry/courtyard";
import { boundsOfPoints } from "../../../../../shared/pcb-geometry/region-rings";
import { roundedGap } from "../../../../../shared/pcb-geometry/rounded-shape";
import type { RoundedShape } from "../../../../../shared/pcb-geometry/rounded-shape-types";
import { isRefdesLabel } from "../../../../../shared/rendering/pcb/footprint-labels";
import { boxesOverlap, mm, xy, type Box } from "./board-model";
import { beyondLimit, distanceMm, NO_LIMIT, push, type CheckResult, type Chip, type Fields, type Finding, type ReviewBoard } from "./review-board";
import { printOverHoles } from "./printed-names";
import { planeCoverage } from "./review-planes";

const LISTED = 15;
const listed = (names: readonly string[]) => names.length > LISTED ? [...names.slice(0, LISTED), `${names.length - LISTED} more`] : names;

// ---- Placement ------------------------------------------------------------

export function checkPlacement(review: ReviewBoard): CheckResult {
  const { board, ctx } = review;
  const findings: Finding[] = [];
  const outside: string[] = [];
  const connectors: Array<{ value: number; row: Fields }> = [];
  let withoutArea = 0;
  for (const placement of board.pcb.placements) {
    const { top, bottom, source } = ctx.placementCourtyard(placement.id);
    const rings = [...top, ...bottom];
    const extent = board.extent(placement);
    if (!rings.length || !extent) { withoutArea += 1; continue; }
    const corners = rings.flat();
    const beyond = corners.filter((point) => !regionContainsPoint(ctx.boardRegion, point));
    if (!boxesOverlap(extent, board.box) || (beyond.length === corners.length && !regionContainsPoint(ctx.boardRegion, placement.positionMm))) {
      outside.push(placement.reference);
      continue;
    }
    const inside = rings.every((ring) => polygonInsideRegion(ctx.boardRegion, ring));
    const edgeMm = inside ? Math.min(...rings.map((ring) => regionBoundaryDistanceRing(ctx.boardRegion, ring))) : 0;
    const connector = review.isConnector(placement);
    if (connector) connectors.push({ value: edgeMm, row: { part: placement.reference, footprint: placement.footprint.name, at_mm: xy(placement.positionMm), to_board_edge_mm: mm(edgeMm) } });
    if (inside) continue;
    const overMm = beyond.reduce((most, point) => Math.max(most, regionBoundaryDistancePoint(ctx.boardRegion, point)), 0);
    findings.push({ what: "courtyard_over_board_edge", weight: overMm * (connector ? 0.001 : 1), row: { part: placement.reference, at_mm: xy(placement.positionMm), over_the_edge_mm: beyond.length ? mm(overMm) : "a cut-out or a corner of the outline runs into it",
      ...(source === "fallback" ? { courtyard: "none stored with the footprint: its body and pads plus the board's courtyard margin" } : {}), ...(connector ? { connector: true } : {}), limit_mm: 0, limit_from: "the board outline" } });
  }
  if (outside.length) findings.push({ what: "part_outside_board", weight: outside.length, row: { parts: listed(outside), parts_in_all: outside.length, measured: "outside the board outline, not placed yet", limit_from: "the board outline" } });
  findings.push(...beyondLimit(review, "connector_edge_mm", "connector_far_from_edge", connectors));

  const texts = silkscreenTexts(review);
  texts.forEach((one, index) => {
    for (const other of texts.slice(index + 1)) {
      if (one.side !== other.side || !(one.reference || other.reference) || !boxesOverlap(one.box, other.box) || roundedGap(one.shape, other.shape) > 0) continue;
      const box = { minX: Math.max(one.box.minX, other.box.minX), maxX: Math.min(one.box.maxX, other.box.maxX), minY: Math.max(one.box.minY, other.box.minY), maxY: Math.min(one.box.maxY, other.box.maxY) };
      findings.push({ what: "overlapping_silkscreen_texts", weight: (box.maxX - box.minX) * (box.maxY - box.minY), row: { texts: [one.name, other.name], side: one.side, at_mm: xy({ x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 }), limit: "texts must not overlap to be readable" } });
    }
  });

  for (const { print, hole, atMm } of printOverHoles(board.pcb)) {
    findings.push({ what: "print_over_hole", weight: print.startsWith("name ") ? 1 : 0, row: { print, hole, at_mm: xy(atMm), measured: "the drill takes the print away there", limit: "print must not lie over a hole to be readable" } });
  }

  let marksChecked = 0;
  const unmarked = new Map<string, { parts: string[]; turn: number; at: PcbPointMm }>();
  const turns = new Map<string, number | null>();
  for (const chip of review.chips) {
    const { footprint } = chip.placement;
    if (!footprint.preview || chip.pads.length < 2) continue;
    marksChecked += 1;
    if (!turns.has(footprint.footprintId)) turns.set(footprint.footprintId, sameWhenTurned(review, chip));
    const turn = turns.get(footprint.footprintId);
    if (!turn || isMarkedOnBoard(review, chip)) continue;
    const known = unmarked.get(footprint.footprintId);
    if (known) known.parts.push(chip.ref);
    else unmarked.set(footprint.footprintId, { parts: [chip.ref], turn, at: chip.placement.positionMm });
  }
  for (const { parts, turn, at } of unmarked.values()) {
    findings.push({ what: "no_visible_pin_1", weight: parts.length, row: { parts: listed(parts), at_mm: xy(at), measured: `pads and silkscreen look the same when the part is turned by ${turn} degrees, and no drawing of the board stands beside pin 1`, remedy: "print a small dot or line beside pin 1: drawings of pcb_edit_features", limit: NO_LIMIT } });
  }

  return {
    lookedAt: { parts: board.pcb.placements.length, ...(withoutArea ? { parts_without_footprint_area: withoutArea } : {}), connectors: connectors.length, silkscreen_texts: texts.length, chips_for_pin_1: marksChecked },
    findings, measured: { connectors: connectors.sort((a, b) => b.value - a.value).map((item) => item.row) },
    how: "Connectors are recognised by reference (J, P, CN, CON) or footprint name; to_board_edge_mm runs from the courtyard. A courtyard over the edge is normal for a connector that reaches out of the board. " +
      `Overlap of texts compares the convex hulls of their strokes. The pin-1 test compares the drawn footprint with itself turned by 90, 180 and 270 degrees, and looks for a drawing or text of the board that ends within ${MARK_REACH_MM} mm of pin 1 and nearer to it than to any other pad; it does not see marks on the part itself.`,
  };
}

interface SilkText { name: string; reference: boolean; side: "top" | "bottom"; shape: RoundedShape; box: Box }

function silkscreenTexts(review: ReviewBoard): SilkText[] {
  const references = new Set(review.board.pcb.placements.flatMap((placement) => (placement.footprint.preview?.labels ?? []).filter(isRefdesLabel).map((label) => `${placement.id} ${label.id}`)));
  const overlays = new Map(review.board.pcb.overlayTexts.map((item) => [item.id, item.text]));
  const texts = new Map<string, { name: string; reference: boolean; side: "top" | "bottom"; points: PcbPointMm[]; radiusMm: number }>();
  for (const { face, pointsMm, widthMm, source } of review.ctx.silkArtwork().strokes) {
    if (source.kind === "overlayShape" || (source.kind === "placement" && !("labelId" in source))) continue;
    const id = source.kind === "overlayText" ? source.textId : `${source.placementId} ${source.labelId}`;
    const reference = references.has(id);
    const name = source.kind === "overlayText" ? `"${overlays.get(source.textId) ?? ""}"` : reference ? review.board.ref(source.placementId) : `text of ${review.board.ref(source.placementId)}`;
    const text = texts.get(`${face} ${id}`) ?? { name, reference, side: face, points: [], radiusMm: widthMm / 2 };
    text.points.push(...pointsMm);
    texts.set(`${face} ${id}`, text);
  }
  return [...texts.values()].map(({ points, radiusMm, ...text }) => {
    const hull = convexHull(points);
    const box = boundsOfPoints(points);
    return { ...text, shape: { core: hull.length ? hull : points, radiusMm }, box: { minX: box.minX - radiusMm, minY: box.minY - radiusMm, maxX: box.maxX + radiusMm, maxY: box.maxY + radiusMm } };
  });
}

/** A mark further from pin 1 than this does not read as belonging to it. */
const MARK_REACH_MM = 1.5;

/** Print that was drawn on the board and lies whole beside pin 1 of this part. */
function isMarkedOnBoard(review: ReviewBoard, { placement, pads }: Chip): boolean {
  const first = pads.find((pad) => pad.number === "1" || pad.number === "A1");
  if (!first) return false;
  const face = review.board.side(placement);
  const near = review.board.pads.filter((pad) => pad.layers.some((layer) => first.layers.includes(layer)) && roundedGap(pad.record.rounded, first.record.rounded) <= 2 * MARK_REACH_MM);
  const { strokes, regions } = review.ctx.silkArtwork();
  const drawn = new Map<string, PcbPointMm[]>();
  for (const { face: side, source, points } of [...strokes.map((item) => ({ ...item, points: item.pointsMm })), ...regions.map((item) => ({ ...item, points: item.ring }))]) {
    if (side !== face || source.kind === "placement") continue;
    for (const point of points) push(drawn, source.kind === "overlayText" ? source.textId : source.shapeId, point);
  }
  const gap = (point: PcbPointMm, pad: Chip["pads"][number]) => roundedGap({ core: [point], radiusMm: 0 }, pad.record.rounded);
  return [...drawn.values()].some((points) => points.every((point) => {
    const own = gap(point, first);
    return own <= MARK_REACH_MM && near.every((pad) => pad === first || gap(point, pad) > own);
  }));
}

/** Two drawings count as the same when no point of one is further than this from the other: about the width of a silkscreen line. */
const MARK_MM = 0.2;

/** The smallest turn that maps the pads and the silkscreen of a part on themselves; null when something shows the direction. */
function sameWhenTurned(review: ReviewBoard, { placement, pads }: Chip): number | null {
  const centre = { x: pads.reduce((sum, pad) => sum + pad.centerMm.x, 0) / pads.length, y: pads.reduce((sum, pad) => sum + pad.centerMm.y, 0) / pads.length };
  const references = new Set((placement.footprint.preview?.labels ?? []).filter(isRefdesLabel).map((label) => label.id));
  const { strokes, regions } = review.ctx.silkArtwork();
  const lines = [...strokes.map(({ source, pointsMm }) => ({ source, points: pointsMm })), ...regions.map(({ source, ring }) => ({ source, points: [...ring, ring[0]!] }))]
    .filter(({ source }) => source.kind === "placement" && source.placementId === placement.id && !("labelId" in source && references.has(source.labelId)));
  const cell = (value: number) => Math.floor(value / MARK_MM);
  const ink: PcbPointMm[] = [];
  const cells = new Map<string, PcbPointMm[]>();
  for (const { points } of lines) {
    for (let index = 1; index < points.length; index += 1) {
      const [a, b] = [points[index - 1]!, points[index]!];
      const steps = Math.max(1, Math.ceil(distanceMm(a, b) / (MARK_MM / 2)));
      for (let step = 0; step <= steps; step += 1) {
        const point = { x: a.x + (b.x - a.x) * step / steps, y: a.y + (b.y - a.y) * step / steps };
        ink.push(point);
        push(cells, `${cell(point.x)} ${cell(point.y)}`, point);
      }
    }
  }
  const inked = (point: PcbPointMm) => [-1, 0, 1].some((dx) => [-1, 0, 1].some((dy) => cells.get(`${cell(point.x) + dx} ${cell(point.y) + dy}`)?.some((other) => distanceMm(point, other) <= MARK_MM)));
  for (const degrees of [90, 180, 270]) {
    const [cos, sin] = [Math.round(Math.cos(degrees * Math.PI / 180)), Math.round(Math.sin(degrees * Math.PI / 180))];
    const turn = (point: PcbPointMm): PcbPointMm => ({ x: centre.x + (point.x - centre.x) * cos - (point.y - centre.y) * sin, y: centre.y + (point.x - centre.x) * sin + (point.y - centre.y) * cos });
    const samePads = pads.every((pad) => pads.some((other) => distanceMm(turn(pad.centerMm), other.centerMm) < 0.05 && sameShape(pad.record, other.record)));
    if (samePads && ink.every((point) => inked(turn(point)))) return degrees;
  }
  return null;
}

function sameShape(a: Chip["pads"][number]["record"], b: Chip["pads"][number]["record"]): boolean {
  const near = (one: number, other: number) => Math.abs(one - other) < 0.02;
  return a.rounded.core.length === b.rounded.core.length && near(a.rounded.radiusMm, b.rounded.radiusMm) && near(a.widthMm, b.widthMm) && near(a.heightMm, b.heightMm);
}

// ---- Set-up of the board --------------------------------------------------

export function checkSetup(review: ReviewBoard): CheckResult {
  const { board, ctx, groundNets, supplyNets } = review;
  const { netClasses, perNetClassAssignments = {} } = board.pcb.board;
  const { netNames } = board.pcb;
  const findings: Finding[] = [];
  const netIds = Object.keys(netNames);
  const used = new Set(netIds.map((id) => ctx.resolver.netClassIdOf(id)));
  const [first, ...others] = netClasses;
  const unused = others.filter((item) => !used.has(item.id)).map((item) => item.name);
  if (unused.length) findings.push({ what: "unused_net_class", weight: unused.length, row: { net_classes: unused, measured: "no net uses it, so its widths and clearances have no effect" } });

  const plain = [...supplyNets, ...groundNets].filter((id) => ctx.resolver.netClassIdOf(id) === first?.id).map((id) => netNames[id]!);
  if (plain.length && first) findings.push({ what: "supply_net_in_default_class", weight: plain.length, row: { nets: listed(plain), nets_in_all: plain.length, net_class: first.name, class_width_mm: first.traceWidthMm, limit: NO_LIMIT } });

  const stale = Object.entries(perNetClassAssignments).filter(([netId, classId]) => !(netId in netNames) || !netClasses.some((item) => item.id === classId));
  if (stale.length) findings.push({ what: "stale_class_assignment", weight: stale.length, row: { assignments: stale.length, measured: "they name a net or a net class that no longer exists, so they have no effect" } });

  const names = (ids: Iterable<string>) => listed([...ids].map((id) => netNames[id]!));
  const groundZones = review.pours.filter((pour) => groundNets.has(pour.netId));
  if (groundNets.size && !groundZones.length) {
    findings.push({ what: "no_ground_zone", weight: 1, row: { ground_nets: names(groundNets), measured: "no zone on a ground net makes copper, so no net has a ground plane as its return path", limit: NO_LIMIT } });
  } else if (groundZones.length) {
    const without = [...planeCoverage(review).byNet].filter(([, net]) => net.trackMm > 0 && net.groundMm === 0).sort((a, b) => b[1].trackMm - a[1].trackMm).map(([netId]) => netId);
    if (without.length) findings.push({ what: "net_without_ground_return", weight: without.length, row: { nets: names(without), nets_in_all: without.length, measured: "no part of their tracks has a ground zone on a neighbour layer", limit: NO_LIMIT } });
  }

  const holes = board.pcb.placements.filter((item) => /^(H|MH)\d/i.test(item.reference) || /mountinghole/i.test(item.footprint.name));
  if (!holes.length && !board.pcb.freeHoles.length) findings.push({ what: "no_mounting_hole", weight: 1, row: { measured: "no free hole and no mounting hole part", note: "For information only: many boards need none." } });
  return {
    lookedAt: { nets: netIds.length, net_classes: netClasses.length, ground_nets: groundNets.size, supply_nets: supplyNets.size, zones: ctx.copperZones.length, mounting_hole_parts: holes.length, free_holes: board.pcb.freeHoles.length },
    findings, how: "Ground and supply nets come from power symbols, pin types and net names; `assumed` lists them.",
  };
}
