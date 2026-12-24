/**
 * Finds a readable place for printed reference names: off the pads, inside the
 * board, clear of other print, and not under a neighbour. A name that already
 * reads well stays where it is, so running this twice changes nothing.
 *
 * Works on boxes. Every box is at least as large as what it stands for, so a
 * place it accepts passes the silkscreen checks; a tight one may be missed.
 */
import type { DesignerPcbProjection, PcbPlacedPart, PcbPointMm, PcbReferenceText } from "../../../../sdks/designer";
import { DEFAULT_SILK_TO_EDGE_MM, DEFAULT_SILK_TO_MASK_MM } from "../../../drc/checks/silkscreen";
import { DEFAULT_COURTYARD_FALLBACK_MM } from "../../../drc/checks/courtyard";
import { FAB_PRESETS } from "../../../drc/fab-presets";
import { buildCopperRecords } from "../../../pcb-connectivity/copper-records";
import { buildBoardRegion, polygonInsideRegion, regionContainsPoint, type BoardRegion } from "../../../pcb-geometry/board-region";
import { localCourtyardBoxMm, placedCourtyardBoxMm, type CourtyardBoxMm as Box } from "../../../pcb-geometry/courtyard-box";
import { placementMirrorX, transformPadCenterMm } from "../../../pcb-geometry/pad-geometry";
import { drillSlotCenterline } from "../pcb-drills";
import { currentReferenceText, printedReference, withReferenceText } from "../reference-text";
import { apertureShapeRing } from "./aperture-shape";
import { buildMaskOpenings, buildPadShapeIndex } from "./mask-artwork";
import { buildSilkArtwork, type SilkFace, type SilkSource } from "./silk-artwork";

export interface ReferenceTextPlan {
  updates: Array<{ placementId: string; text: PcbReferenceText }>;
  /** Names that still touch a pad, other print or the edge: there was no better place nearby. */
  crowded: string[];
}

export interface ReferenceTextPlanOptions {
  /** Each part's courtyard in its own frame, by placement id; without it, one is derived from the footprint. */
  courtyards?: Readonly<Record<string, Box>>;
  /** Only these names may move. */
  placementIds?: ReadonlySet<string>;
}

/** Space between two pieces of print, so that a name is not read together with its neighbour. */
const PRINT_GAP_MM = 0.15;
const SIDE_STEPS_MM = [0, 0.4, 0.8, 1.4, 2];
/** How far a name may slide along its part, as a share of the room there. */
const SLIDES = [0, -0.5, 0.5, -1, 1];
const PASSES = 3;

const WEIGHT = { pad: 100, name: 80, print: 40, neighbour: 20, via: 2, ownBody: 1 };
const OFF_BOARD = 1_000;
/** Below this, only a covered via or the part's own body is touched. */
const CROWDED = 4;

interface Obstacle { box: Box; weight: number }
interface Name { placement: PcbPlacedPart; face: SilkFace; box: Box }

const around = (points: readonly PcbPointMm[], grow = 0): Box => ({
  minX: Math.min(...points.map((point) => point.x)) - grow, minY: Math.min(...points.map((point) => point.y)) - grow,
  maxX: Math.max(...points.map((point) => point.x)) + grow, maxY: Math.max(...points.map((point) => point.y)) + grow,
});
const grown = (box: Box, by: number): Box => ({ minX: box.minX - by, minY: box.minY - by, maxX: box.maxX + by, maxY: box.maxY + by });
const shifted = (box: Box, by: PcbPointMm): Box => ({ minX: box.minX + by.x, minY: box.minY + by.y, maxX: box.maxX + by.x, maxY: box.maxY + by.y });
const merged = (a: Box, b: Box): Box => ({ minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) });
const corners = (box: Box): PcbPointMm[] => [{ x: box.minX, y: box.minY }, { x: box.maxX, y: box.minY }, { x: box.maxX, y: box.maxY }, { x: box.minX, y: box.maxY }];
/** Overlap in mm²; two boxes that only just meet do not overlap. */
function overlap(a: Box, b: Box): number {
  const width = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
  const height = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
  return width > 1e-6 && height > 1e-6 ? width * height : 0;
}

/** The ink of the name as it would be printed; null when the part prints none. */
function nameOf(placement: PcbPlacedPart): Name | null {
  const label = printedReference(placement.footprint.preview);
  if (!label) return null;
  const { strokes } = buildSilkArtwork({
    placements: [{ ...placement, footprint: { ...placement.footprint, preview: { ...placement.footprint.preview!, graphics: [], labels: [label] } } }],
    overlayShapes: [], overlayTexts: [],
  });
  if (strokes.length === 0) return null;
  return { placement, face: strokes[0]!.face, box: around(strokes.flatMap((stroke) => stroke.pointsMm), strokes[0]!.widthMm / 2) };
}

/** `text` for a name whose anchor is at `at` on the board and which reads at `angle`. */
function textAt(placement: PcbPlacedPart, at: PcbPointMm, angle: number, heightMm: number | undefined): PcbReferenceText {
  const mirrorX = placementMirrorX(placement);
  const turned = transformPadCenterMm({ x: at.x - placement.positionMm.x, y: at.y - placement.positionMm.y }, -placement.rotationDeg, false);
  const rotationDeg = mirrorX ? placement.rotationDeg - angle : angle - placement.rotationDeg;
  return { atMm: { x: mirrorX ? -turned.x : turned.x, y: turned.y }, rotationDeg: ((rotationDeg % 360) + 360) % 360, ...(heightMm === undefined ? {} : { heightMm }) };
}

export function planReferenceTexts(projection: DesignerPcbProjection, options: ReferenceTextPlanOptions = {}): ReferenceTextPlan {
  const sheet = new Sheet(projection, options.courtyards);
  const stored = new Map(projection.placements.map((placement) => [placement.id, placement.referenceText ?? null]));
  const movable = [...sheet.names.keys()].filter((id) => !options.placementIds || options.placementIds.has(id))
    // A small part has the fewest places to choose from.
    .sort((a, b) => sheet.areaOf(a) - sheet.areaOf(b) || (a < b ? -1 : 1));
  const moved = new Map<string, PcbReferenceText>();
  for (let pass = 0; pass < PASSES; pass += 1) {
    let changed = false;
    for (const id of movable) {
      const cost = sheet.costOf(id);
      const best = cost > 0 ? bestPlace(sheet.names.get(id)!, sheet.bodyOf(id), (box) => sheet.costOf(id, box), cost) : null;
      if (!best) continue;
      moved.set(id, best.text);
      sheet.names.set(id, best.name);
      changed = true;
    }
    if (!changed) break;
  }
  return {
    updates: [...moved].filter(([id, text]) => JSON.stringify(text) !== JSON.stringify(stored.get(id))).map(([placementId, text]) => ({ placementId, text })),
    crowded: movable.filter((id) => sheet.costOf(id) > CROWDED),
  };
}

/** Parts whose name touches a pad, other print or the edge as the board is now. */
export function crowdedReferenceTexts(projection: DesignerPcbProjection, options: Pick<ReferenceTextPlanOptions, "courtyards"> = {}): string[] {
  const sheet = new Sheet(projection, options.courtyards);
  return [...sheet.names.keys()].filter((id) => sheet.costOf(id) > CROWDED);
}

/** The board with all its names, and what it costs to print a name at some place. */
class Sheet {
  readonly names: Map<string, Name>;
  private readonly region: BoardRegion;
  private readonly surroundings: Surroundings;
  private readonly edgeGapMm: number;

  constructor(projection: DesignerPcbProjection, courtyards: ReferenceTextPlanOptions["courtyards"]) {
    const { board, placements } = projection;
    this.region = buildBoardRegion(board.outline, board.cutouts ?? []);
    this.edgeGapMm = board.designRules.silkscreen?.silkToBoardEdgeMm ?? DEFAULT_SILK_TO_EDGE_MM;
    const fallbackMm = board.designRules.dfm?.courtyardFallbackMm ?? DEFAULT_COURTYARD_FALLBACK_MM;
    // A part still waiting beside the board keeps its name as it is.
    const onBoard = placements.filter((placement) => regionContainsPoint(this.region, placement.positionMm));
    this.names = new Map(onBoard.flatMap((placement) => { const name = nameOf(placement); return name ? [[placement.id, name] as const] : []; }));
    this.surroundings = new Surroundings(projection, onBoard, (placement) => {
      const local = courtyards?.[placement.id] ?? localCourtyardBoxMm(placement, undefined, fallbackMm);
      return local && placedCourtyardBoxMm(local, placement);
    });
  }

  bodyOf(id: string): Box { return this.surroundings.bodyOf(this.names.get(id)!.placement); }

  areaOf(id: string): number {
    const box = this.bodyOf(id);
    return (box.maxX - box.minX) * (box.maxY - box.minY);
  }

  costOf(id: string, box = this.names.get(id)!.box): number {
    const { placement, face } = this.names.get(id)!;
    let cost = this.surroundings.cost(placement, face, box);
    for (const other of this.names.values())
      if (other.placement.id !== id && other.face === face) cost += WEIGHT.name * overlap(box, grown(other.box, PRINT_GAP_MM));
    return cost + (polygonInsideRegion(this.region, corners(grown(box, this.edgeGapMm))) ? 0 : OFF_BOARD);
  }
}

/** The ink of the name around its anchor, read at `angle`. */
function inkAt(placement: PcbPlacedPart, angle: number): Box | null {
  const text = textAt(placement, placement.positionMm, angle, placement.referenceText?.heightMm);
  const name = nameOf(withReferenceText({ ...placement, referenceText: text }));
  return name && shifted(name.box, { x: -placement.positionMm.x, y: -placement.positionMm.y });
}

interface Place { text: PcbReferenceText; name: Name; cost: number }

function bestPlace(name: Name, body: Box, costOf: (box: Box) => number, now: number): Place | null {
  const { placement } = name;
  const heightMm = placement.referenceText?.heightMm;
  let best: Place | null = null;
  const consider = (ink: Box, angle: number, centre: PcbPointMm): boolean => {
    const at = { x: centre.x - (ink.minX + ink.maxX) / 2, y: centre.y - (ink.minY + ink.maxY) / 2 };
    const box = shifted(ink, at);
    const cost = costOf(box);
    if (cost < (best?.cost ?? now) - 1e-9) {
      const text = textAt(placement, at, angle, heightMm);
      best = { text, cost, name: { ...name, placement: withReferenceText({ ...placement, referenceText: text }), box } };
    }
    return cost === 0;
  };
  const middle = { x: (body.minX + body.maxX) / 2, y: (body.minY + body.maxY) / 2 };
  const [flat, upright] = [inkAt(placement, 0)!, inkAt(placement, 90)!];
  for (const step of SIDE_STEPS_MM) {
    // Above, below, right and left; beside a part first lying, then standing.
    for (const [ink, angle, dx, dy] of [[flat, 0, 0, 1], [flat, 0, 0, -1], [flat, 0, 1, 0], [flat, 0, -1, 0], [upright, 90, 1, 0], [upright, 90, -1, 0]] as const) {
      const size = { x: ink.maxX - ink.minX, y: ink.maxY - ink.minY };
      const reach = { x: (body.maxX - body.minX + size.x) / 2 + PRINT_GAP_MM + step, y: (body.maxY - body.minY + size.y) / 2 + PRINT_GAP_MM + step };
      const room = { x: Math.max(size.x, body.maxX - body.minX) / 2, y: Math.max(size.y, body.maxY - body.minY) / 2 };
      for (const slide of SLIDES)
        if (consider(ink, angle, { x: middle.x + dx * reach.x + (dx ? 0 : slide * room.x), y: middle.y + dy * reach.y + (dy ? 0 : slide * room.y) })) return best;
    }
  }
  // Only a large part has room for its name between its pads.
  for (const [ink, angle] of [[flat, 0], [upright, 90]] as const) if (consider(ink, angle, middle)) return best;
  return best;
}

/** Everything on the board a name can collide with, except other names. */
class Surroundings {
  private readonly fixed: Record<SilkFace, Array<Obstacle & { owner?: string }>> = { top: [], bottom: [] };
  private readonly bodies = new Map<string, Box>();
  private readonly near = new Map<string, Obstacle[]>();

  constructor(projection: DesignerPcbProjection, onBoard: readonly PcbPlacedPart[], courtyardOf: (placement: PcbPlacedPart) => Box | null) {
    const { board } = projection;
    const toMask = Math.max(board.designRules.silkscreen?.silkToMaskClearanceMm ?? DEFAULT_SILK_TO_MASK_MM, (board.fabricator === "custom" ? 0 : FAB_PRESETS[board.fabricator].silkToMaskMm) ?? 0);
    const body = (id: string, box: Box) => { const known = this.bodies.get(id); this.bodies.set(id, known ? merged(known, box) : box); };
    for (const opening of buildMaskOpenings({
      solderMaskExpansionMm: board.solderMaskExpansionMm, layerCount: board.layerCount, placements: projection.placements, freePads: projection.freePads, vias: projection.vias,
      records: buildCopperRecords({ layerCount: board.layerCount, placements: projection.placements, padNetIds: new Map(Object.entries(projection.padNets ?? {})),
        freePads: projection.freePads, traces: projection.traces, vias: projection.vias }),
      padShapes: buildPadShapeIndex(projection.placements, projection.freePads),
    })) {
      const box = around(apertureShapeRing(opening.shape, opening.centerMm), toMask);
      this.fixed[opening.face].push({ box, weight: WEIGHT.pad });
      if (opening.anchor.kind === "pad") body(opening.anchor.placementId, box);
    }
    for (const hole of projection.freeHoles) {
      const slot = drillSlotCenterline(hole.centerMm, hole.drillSlot);
      const box = around(slot ? [slot.a, slot.b] : [hole.centerMm], (slot?.widthMm ?? hole.drillMm) / 2 + toMask);
      this.fixed.top.push({ box, weight: WEIGHT.pad });
      this.fixed.bottom.push({ box, weight: WEIGHT.pad });
    }
    for (const via of projection.vias)
      for (const face of ["top", "bottom"] as const) this.fixed[face].push({ box: grown(around([via.centerMm]), via.diameterMm / 2), weight: WEIGHT.via });
    const isName = (source: SilkSource) => source.kind === "placement" && "labelId" in source &&
      printedReference(projection.placements.find((placement) => placement.id === source.placementId)?.footprint.preview)?.id === source.labelId;
    for (const { face, pointsMm, widthMm, source } of buildSilkArtwork(projection).strokes) {
      if (isName(source)) continue;
      for (let i = 1; i < pointsMm.length; i += 1) this.fixed[face].push({ box: around([pointsMm[i - 1]!, pointsMm[i]!], widthMm / 2 + PRINT_GAP_MM), weight: WEIGHT.print });
      if (source.kind === "placement" && "graphicIndex" in source) body(source.placementId, around(pointsMm, widthMm / 2));
    }
    for (const placement of onBoard) {
      const box = courtyardOf(placement);
      if (!box) continue;
      if (!this.bodies.has(placement.id)) this.bodies.set(placement.id, box);
      this.fixed[placement.layer === "B.Cu" ? "bottom" : "top"].push({ box, weight: WEIGHT.neighbour, owner: placement.id });
    }
  }

  bodyOf(placement: PcbPlacedPart): Box { return this.bodies.get(placement.id) ?? around([placement.positionMm]); }

  cost(placement: PcbPlacedPart, face: SilkFace, box: Box): number {
    let cost = 0;
    for (const obstacle of this.around(placement, face)) cost += obstacle.weight * overlap(box, obstacle.box);
    return cost;
  }

  /** What a name of this part can reach; the rest of a large board never matters. */
  private around(placement: PcbPlacedPart, face: SilkFace): Obstacle[] {
    const key = `${face} ${placement.id}`;
    const known = this.near.get(key);
    if (known) return known;
    const reach = grown(this.bodyOf(placement), 20);
    const found = this.fixed[face].filter((item) => overlap(reach, item.box) > 0)
      .map((item) => item.owner === placement.id ? { box: this.bodyOf(placement), weight: WEIGHT.ownBody } : item);
    this.near.set(key, found);
    return found;
  }
}

export type ReferenceTextSide = "above" | "below" | "left" | "right" | "centre";

const SIDES: Record<ReferenceTextSide, readonly [number, number]> = { above: [0, 1], below: [0, -1], left: [-1, 0], right: [1, 0], centre: [0, 0] };

/**
 * The text that prints the name of one part close beside it, or on its middle, as seen
 * from the top of the board. It lies flat; only on a part that is too narrow for that and
 * taller than wide does the centred name stand. Neighbours are not looked at: this is the
 * place the user asked for. Null when the reference has no printable character.
 */
export function referenceTextBeside(projection: DesignerPcbProjection, placement: PcbPlacedPart, side: ReferenceTextSide): PcbReferenceText | null {
  const alone = { ...projection, placements: [placement], freePads: [], freeHoles: [], traces: [], vias: [], overlayShapes: [], overlayTexts: [] };
  const body = new Surroundings(alone, [placement], () => null).bodyOf(placement);
  const size = (box: Box) => ({ x: box.maxX - box.minX, y: box.maxY - box.minY });
  const flat = inkAt(placement, 0);
  if (!flat) return null;
  const stands = side === "centre" && size(flat).x > size(body).x && size(body).y > size(body).x;
  const ink = stands ? inkAt(placement, 90)! : flat;
  const [dx, dy] = SIDES[side];
  return textAt(placement, {
    x: (body.minX + body.maxX - ink.minX - ink.maxX) / 2 + dx * ((size(body).x + size(ink).x) / 2 + PRINT_GAP_MM),
    y: (body.minY + body.maxY - ink.minY - ink.maxY) / 2 + dy * ((size(body).y + size(ink).y) / 2 + PRINT_GAP_MM),
  }, stands ? 90 : 0, currentReferenceText(placement)?.heightMm);
}

/** The text that prints the name of `placement` centred at `at`, reading at `angle` degrees. */
export function referenceTextAt(placement: PcbPlacedPart, at: PcbPointMm, angle: number, heightMm?: number): PcbReferenceText {
  return textAt(placement, at, angle, heightMm ?? currentReferenceText(placement)?.heightMm);
}
