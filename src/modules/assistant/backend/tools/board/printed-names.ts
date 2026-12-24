import type { DesignerBatchableCommand, DesignerPcbProjection, PcbPointMm, PcbReferenceText } from "../../../../../sdks/designer";
import { pointInPolygon } from "../../../../../shared/pcb-geometry/pcb-clearance-geometry";
import { segmentToSegmentDistance } from "../../../../../shared/pcb-geometry/pcb-trace-geometry";
import { crowdedReferenceTexts, planReferenceTexts } from "../../../../../shared/rendering/pcb/artwork/reference-text-plan";
import { buildSilkArtwork, type SilkSource } from "../../../../../shared/rendering/pcb/artwork/silk-artwork";
import { drillSlotCenterline } from "../../../../../shared/rendering/pcb/pcb-drills";
import { printedReference, withReferenceText } from "../../../../../shared/rendering/pcb/reference-text";
import { at, type BoardModel } from "./board-model";

/** Which names may be moved: those of `ids` and any that the edit covers, all on the board, or none. */
export type NameScope = { ids: ReadonlySet<string> } | "all" | "none";

interface NamePlan { commands: DesignerBatchableCommand[]; report: Record<string, unknown> }

/** Where the reference names go once the board looks like `future`. `set` holds the ones the caller places. */
export function planNames(board: BoardModel, future: DesignerPcbProjection, scope: NameScope, set: ReadonlyMap<string, PcbReferenceText | null> = new Map()): NamePlan {
  const { courtyards } = board;
  const projection = { ...future, placements: future.placements.map((item) => set.has(item.id) ? withReferenceText({ ...item, referenceText: set.get(item.id) ?? undefined }) : item) };
  const free = (ids: Iterable<string>) => new Set([...ids].filter((id) => !set.has(id)));
  const covered = () => {
    const before = new Set(crowdedReferenceTexts(board.pcb, { courtyards }));
    return crowdedReferenceTexts(projection, { courtyards }).filter((id) => !before.has(id));
  };
  const plan = scope === "none" ? { updates: [], crowded: [] }
    : planReferenceTexts(projection, { courtyards, placementIds: free(scope === "all" ? projection.placements.map((item) => item.id) : [...scope.ids, ...covered()]) });
  const refs = (ids: readonly string[]) => ids.map((id) => board.ref(id));
  const hidden = [...set].filter(([, text]) => text?.hidden).map(([id]) => id);
  const moved = [...[...set].filter(([id, text]) => !text?.hidden && isElsewhere(board, id, text)).map(([id]) => id), ...plan.updates.map((item) => item.placementId)];
  const changed = [...set.keys()].filter((id) => !hidden.includes(id) && !moved.includes(id));
  const updates = [...[...set].map(([placementId, text]) => ({ placementId, text })), ...plan.updates];
  return {
    commands: updates.length ? [{ type: "pcb_set_reference_texts", updates }] : [],
    report: {
      ...(moved.length ? { names_moved: refs(moved) } : {}), ...(hidden.length ? { names_hidden: refs(hidden) } : {}), ...(changed.length ? { names_changed: refs(changed) } : {}),
      ...(plan.crowded.length ? { names_without_room: refs(plan.crowded) } : {}),
    },
  };
}

function isElsewhere(board: BoardModel, id: string, text: PcbReferenceText | null): boolean {
  const was = board.placement(id).referenceText ?? null;
  return JSON.stringify([was?.atMm, was?.rotationDeg]) !== JSON.stringify([text?.atMm, text?.rotationDeg]);
}

export interface PrintOverHole {
  /** "name R4", "silkscreen of U1", "text \"SENSOR A\"", "drawing <id>". */
  print: string;
  /** The text or drawing of the board that it is. */
  featureId: string | null;
  /** The part whose printed name it is. */
  nameOf: string | null;
  hole: string;
  holeId: string;
  atMm: PcbPointMm;
}

interface Hole { id: string; name: string; at: PcbPointMm; a: PcbPointMm; b: PcbPointMm; radiusMm: number }

/** Print that lies over the drilled opening of a via or a free hole: it is missing there on the finished board. */
export function printOverHoles(pcb: DesignerPcbProjection, isMeant: (id: string) => boolean = () => true): PrintOverHole[] {
  const holes: Hole[] = [
    ...pcb.vias.filter((via) => isMeant(via.id)).map((via) => ({ id: via.id, name: `via ${via.id}`, at: via.centerMm, a: via.centerMm, b: via.centerMm, radiusMm: via.drillMm / 2 })),
    ...pcb.freeHoles.filter((hole) => isMeant(hole.id)).map((hole) => {
      const slot = drillSlotCenterline(hole.centerMm, hole.drillSlot);
      return { id: hole.id, name: `hole ${hole.id}`, at: hole.centerMm, a: slot?.a ?? hole.centerMm, b: slot?.b ?? hole.centerMm, radiusMm: (slot?.widthMm ?? hole.drillMm) / 2 };
    }),
  ];
  if (!holes.length) return [];
  const { strokes, regions } = buildSilkArtwork(pcb);
  const found = new Map<string, PrintOverHole>();
  const check = (source: SilkSource, covers: (hole: Hole) => boolean) => {
    for (const hole of holes) {
      const own = describeSource(pcb, source);
      const key = `${own.print} ${own.featureId} ${hole.id}`;
      if (!found.has(key) && covers(hole)) found.set(key, { ...own, hole: hole.name, holeId: hole.id, atMm: hole.at });
    }
  };
  for (const { pointsMm, widthMm, source } of strokes) {
    check(source, (hole) => pointsMm.some((end, index) => index > 0 && segmentToSegmentDistance(pointsMm[index - 1]!, end, hole.a, hole.b) < hole.radiusMm + widthMm / 2));
  }
  for (const { ring, source } of regions) check(source, (hole) => pointInPolygon(hole.at, ring));
  return [...found.values()];
}

function describeSource(pcb: DesignerPcbProjection, source: SilkSource): Pick<PrintOverHole, "print" | "featureId" | "nameOf"> {
  if (source.kind === "overlayText") return { print: `text "${pcb.overlayTexts.find((item) => item.id === source.textId)?.text ?? ""}"`, featureId: source.textId, nameOf: null };
  if (source.kind === "overlayShape") return { print: `drawing ${source.shapeId}`, featureId: source.shapeId, nameOf: null };
  const placement = pcb.placements.find((item) => item.id === source.placementId)!;
  const isName = "labelId" in source && printedReference(placement.footprint.preview)?.id === source.labelId;
  return isName ? { print: `name ${placement.reference}`, featureId: null, nameOf: placement.id } : { print: `silkscreen of ${placement.reference}`, featureId: null, nameOf: null };
}

/** For an edit that adds or moves vias or holes (`ids` in `future`): moves the names they would drill away, and says which print they still cover. */
export function clearNames(board: BoardModel, future: DesignerPcbProjection, ids: ReadonlySet<string>): NamePlan & { problems: string[] } {
  const isMeant = (id: string) => ids.has(id);
  const covered = new Set(printOverHoles(future, isMeant).flatMap(({ nameOf }) => nameOf ?? []));
  const { updates } = covered.size ? planReferenceTexts(future, { courtyards: board.courtyards, placementIds: covered }) : { updates: [] };
  const texts = new Map(updates.map((item) => [item.placementId, item.text]));
  const left = printOverHoles({ ...future, placements: future.placements.map((item) => texts.has(item.id) ? withReferenceText({ ...item, referenceText: texts.get(item.id) }) : item) }, isMeant);
  return {
    commands: updates.length ? [{ type: "pcb_set_reference_texts", updates }] : [],
    report: updates.length ? { names_moved: updates.map((item) => board.ref(item.placementId)) } : {},
    problems: left.map(overHoleProblem),
  };
}

export function overHoleProblem({ print, hole, atMm }: PrintOverHole): string {
  return `The ${print} is printed over a ${hole.startsWith("via") ? "via" : "drilled"} hole at ${at(atMm)}, so part of it will be missing.`;
}
