import type { AiTool } from "agentkit/core";
import type { PcbPointMm, PcbVia } from "../../../../../sdks/designer";
import { checkPendingCopper } from "../../../../../shared/drc/legality";
import { padRecordKey, type PourCopperItem } from "../../../../../shared/pcb-connectivity/copper-items";
import { CopperRoom } from "../../../../../shared/pcb-routing/copper-room";
import { circlePoints, copperCovers, edgePoints, filledCopper, gridPoints } from "../../../../../shared/pcb-routing/via-stitching";
import { boardTool, readBoard, refusal, runBoardEdit, withProblems, type BoardToolDeps } from "./board-edit";
import { violationRow } from "./board-checks";
import { areaBox, at, BoardInputError, BoardModel, boxesOverlap, listed, mm, xy, type Box } from "./board-model";
import { AREA_SCHEMA } from "./copper-tool";
import { measuredBoard } from "./measured-board";
import { clearNames } from "./printed-names";
import { count, distanceMm, Groups } from "./review-board";
import { blockerName } from "./route-tool";

interface StitchArgs {
  net: string; layers?: string[]; pattern?: "grid" | "edge" | "around"; pitch_mm?: number; area?: unknown;
  inset_mm?: number; center?: [number, number] | string; radius_mm?: number; count?: number;
  via_diameter_mm?: number; via_drill_mm?: number;
}

const MAX_VIAS = 500;
const MAX_PLACES = 20_000;
/** Turns of a circle that are tried to fit the most vias on it. */
const TURNS = 12;
/** Rows and columns searched for a place inside one piece of a zone. */
const SEARCH_STEPS = 40;
const MAX_ROWS = 20;

const NO_COPPER = "no zone copper of the net on two layers";
const TWIN = "a via or plated pad of the net stands there or close by already";
const OFF_BOARD = "outside the board or too close to its edge";
const FLOATING = "would only join copper that no pad of the net reaches";

type LeftOut = Map<string, { count: number; places: PcbPointMm[]; what: Set<string> }>;

export function stitchTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "pcb_stitch", effect: "write",
    description: "Join the zones of one net on several layers with many vias in one call: over an area on a grid, along the board edge, or in a circle around a point, such as a signal via or a noisy part. " +
      "A via goes only where the net has zone copper on two or more of the layers and every design rule holds; every other place is left out, and the result says how many, why and where. " +
      "On a grid it also looks for a place in each piece of the zones that the grid missed, so that no piece stays alone. Places with a via of the net already are skipped, so a call can be repeated. " +
      "Make the zones first with pcb_edit_areas. For single vias at exact places use pcb_edit_copper. " +
      "Examples: {\"net\": \"GND\", \"pitch_mm\": 5}; {\"net\": \"GND\", \"pattern\": \"edge\", \"pitch_mm\": 3}; {\"net\": \"GND\", \"pattern\": \"around\", \"center\": [12, 8], \"radius_mm\": 1, \"count\": 4}.",
    properties: {
      net: { type: "string" },
      pattern: { type: "string", enum: ["grid", "edge", "around"], description: "Default grid." },
      pitch_mm: { type: "number", exclusiveMinimum: 0, description: "Distance between neighbouring vias. Needed for grid and edge; for around it can replace count." },
      area: { ...AREA_SCHEMA, description: "Only inside this rectangle. Default: the whole board." },
      layers: { type: "array", items: { type: "string" }, minItems: 2, description: "Layers whose zones are to be joined. Default: every layer with a zone of the net." },
      inset_mm: { type: "number", exclusiveMinimum: 0, description: "edge: board edge to via centre. Default: the least the rules allow." },
      center: { type: ["array", "string"], items: { type: "number" }, description: "around: [x_mm, y_mm], or a pad such as \"U1.3\"." },
      radius_mm: { type: "number", exclusiveMinimum: 0, description: "around: centre to via centre." },
      count: { type: "integer", minimum: 1, maximum: MAX_VIAS, description: "around: number of vias." },
      via_diameter_mm: { type: "number", exclusiveMinimum: 0, description: "Default: the net class." }, via_drill_mm: { type: "number", exclusiveMinimum: 0 },
    },
    required: ["net"],
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const plan = planStitching(board, args as unknown as StitchArgs);
      const { vias, report, problems } = plan;
      const leftOut = report.left_out.count;
      // With vias of the net at some of the places, the call has run before: nothing is left to do.
      if (!vias.length && !report.left_out.by_reason.some((row) => row.why === TWIN)) {
        return refusal(context, "no_room", `Nothing was changed. No via fits: ${report.left_out.by_reason.map((row) => `${row.count} of ${report.places} places: ${row.why}`).join("; ")}.`,
          { status: "refused", design_revision: board.pcb.revision, stitching: report });
      }
      const names = clearNames(board, { ...board.pcb, vias: [...board.pcb.vias, ...vias] }, new Set(vias.map((via) => via.id)));
      const outcome = await runBoardEdit(deps, context, designer, input, { toolName: "pcb_stitch", before: board,
        commands: vias.length ? [{ type: "pcb_commit_route", traces: [], vias: vias.map((via) => ({ centerMm: via.centerMm, netId: via.netId, netClassId: via.netClassId, diameterMmOverride: via.diameterMm, drillMmOverride: via.drillMm,
          fromLayer: via.fromLayer, toLayer: via.toLayer, viaType: via.viaType })) }, ...names.commands] : [],
        summary: `${count(vias.length, "via")} placed on ${report.net}, ${count(leftOut, "place")} left out${leftOut ? " (see left_out)" : ""}.`,
        describe: (after) => ({ stitching: { ...report, separate_pieces: { before: plan.piecesOn(board), after: plan.piecesOn(after) } }, ...names.report }) });
      return withProblems(outcome, [...problems, ...names.problems]);
    },
  });
}

function planStitching(board: BoardModel, args: StitchArgs) {
  const { pcb } = board;
  const netId = board.netId(args.net);
  const net = board.netName(netId)!;
  const zoneLayers = board.layers.filter((layer) => pcb.zones.some((zone) => zone.enabled && zone.netId === netId && zone.layer === layer));
  const layers = args.layers ? board.layers.filter((layer) => args.layers!.some((name) => board.layer(name) === layer)) : zoneLayers;
  const without = layers.filter((layer) => !zoneLayers.includes(layer));
  if (layers.length < 2 || without.length) {
    throw new BoardInputError(`${net} has ${zoneLayers.length ? `a zone only on ${zoneLayers.join(", ")}` : `no zone${without.length ? ` on ${without.join(", ")}` : ""}`}. Stitching joins the zones of two or more layers: add one with pcb_edit_areas.`);
  }
  const sizes = { ...(args.via_diameter_mm === undefined ? {} : { viaDiameterMm: args.via_diameter_mm }), ...(args.via_drill_mm === undefined ? {} : { viaDrillMm: args.via_drill_mm }) };

  // Filled with every piece kept: a piece that the board drops because nothing touches it comes back with its via.
  const review = measuredBoard(new BoardModel({ ...pcb, zones: pcb.zones.map((zone) => ({ ...zone, islandRemoval: "never" as const })) }, board.courtyards));
  const room = new CopperRoom(review.ctx, netId, sizes);
  if (room.refusals.length) throw new BoardInputError(room.refusals.map((item) => `${item.message.replaceAll(netId, net)}.`).join(" "));
  const { viaDiameterMm, viaDrillMm, netClassId } = room.profile;
  const area = areaBox(args.area);
  const pattern = placesOf(board, args, room, area);

  const pours = review.pours.filter((pour) => pour.netId === netId);
  const isMeant = (pour: PourCopperItem) => pour.netId === netId && layers.includes(pour.layer);
  const inScope = pours.filter((pour) => isMeant(pour) && (!area || boxesOverlap(pour.bounds, area)));
  const { componentOf } = review.connectivity;
  let groups = new Groups<number>();
  const groupOf = (pour: PourCopperItem) => groups.find(componentOf.get(pour.key)!);
  const padsIn = (group: number) => board.pads.filter((pad) => pad.netId === netId && groups.find(componentOf.get(padRecordKey(pad.record)) ?? -1) === group).length;

  const leftOut: LeftOut = new Map();
  const leave = (why: string, place: PcbPointMm, what?: string) => {
    const row = leftOut.get(why) ?? { count: 0, places: [], what: new Set<string>() };
    row.count += 1;
    row.places.push(place);
    if (what) row.what.add(what);
    leftOut.set(why, row);
  };
  const standing = [...pcb.vias.filter((via) => via.netId === netId).map((via) => via.centerMm), ...board.pads.filter((pad) => pad.netId === netId && pad.record.drillMm > 0).map((pad) => pad.centerMm)];
  const placed: PcbPointMm[] = [];
  const near = (points: readonly PcbPointMm[], place: PcbPointMm, reach: number) => points.some((point) => distanceMm(point, place) < reach - 1e-6);
  const shapes = new Map(review.pours.map((pour) => [pour, filledCopper(pour.rings)]));
  const covers = (pour: PourCopperItem, place: PcbPointMm, radiusMm = viaDrillMm / 2) => copperCovers(shapes.get(pour)!, place, radiusMm);
  const copperAt = (place: PcbPointMm) => pours.filter((pour) => covers(pour, place));
  /** The zones a via at this place would join, or null when it may not stand there. */
  const fit = (place: PcbPointMm, say: typeof leave): PourCopperItem[] | null => {
    if (near(placed, place, room.viaPitchMm)) return say("too close to another via of this call", place), null;
    const blocker = room.viaBlocker(place);
    if (blocker) return blocker.obstacle.kind === "board-edge" ? say(OFF_BOARD, place) : say(`too close to a ${NOUNS[blocker.obstacle.kind]}`, place, blockerName(board, blocker.obstacle)), null;
    const copper = copperAt(place);
    return new Set(copper.filter(isMeant).map((pour) => pour.layer)).size < 2 ? (say(NO_COPPER, place), null) : copper;
  };
  const join = (copper: readonly PourCopperItem[]) => { for (const pour of copper) groups.join(componentOf.get(pour.key)!, componentOf.get(copper[0]!.key)!); };
  const put = (place: PcbPointMm, copper: readonly PourCopperItem[]) => { placed.push(place); join(copper); };
  const fitting = (places: readonly PcbPointMm[]) => places.filter((place) => fit(place, () => {})).length;
  const places = pattern.options.reduce((best, option) => fitting(option) > fitting(best) ? option : best);
  if (!places.length) throw new BoardInputError(`There is no place for a via: ${args.pattern === "around" ? "the circle lies outside the area" : `${area ? "the area" : "the board"} has nothing ${args.pattern === "edge" ? `${mm(pattern.insetMm!)} mm inside the board edge` : "far enough inside the board edge"}`}.`);
  for (const place of places) {
    if (near(standing, place, Math.max(pattern.pitchMm / 2, room.viaPitchMm))) leave(TWIN, place);
    else {
      const copper = fit(place, leave);
      if (copper) put(place, copper);
    }
  }
  const isGrid = args.pattern === undefined || args.pattern === "grid";
  const forPieces = isGrid ? joinPieces() : 0;

  // Beside vias that reach a pad, those that join nothing but loose copper would leave a second, floating net.
  // Where none reaches one yet, the zones came first and the pads follow.
  const reachesPad = (place: PcbPointMm) => padsIn(groupOf(copperAt(place)[0]!)) > 0;
  const kept = placed.some(reachesPad) ? placed.filter((place) => reachesPad(place) || (leave(FLOATING, place), false)) : placed;
  if (kept.length > MAX_VIAS) throw new BoardInputError(tooMany(kept.length));
  let vias = kept.map((centerMm, index): PcbVia => ({ id: `new ${index}`, netId, netClassId, centerMm: { x: Math.round(centerMm.x * 1e6) / 1e6, y: Math.round(centerMm.y * 1e6) / 1e6 }, diameterMm: viaDiameterMm, drillMm: viaDrillMm,
    fromLayer: board.layers[0]!, toLayer: board.layers.at(-1)!, viaType: "through", protection: "tented", provenance: "route" }));
  const broken = new Map(checkPendingCopper(review.ctx, { traces: [], vias }).filter((item) => item.severity === "error")
    .flatMap((item) => item.anchors.flatMap((anchor) => anchor.kind === "via" ? [[anchor.viaId, item] as const] : [])));
  for (const via of vias) {
    const violation = broken.get(via.id);
    if (violation) leave(violation.code, via.centerMm, String((violationRow(board, violation).between as string[]).find((name) => name !== "the new via") ?? ""));
  }
  vias = vias.filter((via) => !broken.has(via.id));
  groups = new Groups();
  for (const via of vias) join(copperAt(via.centerMm));

  const lone = inScope.filter((pour) => !padsIn(groupOf(pour))).sort((a, b) => sizeOf(b) - sizeOf(a));
  const crossed = new Map<string, number>();
  for (const pour of review.pours) {
    const through = pour.netId === netId ? 0 : vias.filter((via) => covers(pour, via.centerMm, 0)).length;
    if (through) crossed.set(`${board.netName(pour.netId)} on ${pour.layer}`, (crossed.get(`${board.netName(pour.netId)} on ${pour.layer}`) ?? 0) + through);
  }
  const wayOut = !vias.some((via) => reachesPad(via.centerMm)) ? `Connect a pad of ${net} to the zones next, with pcb_route or pcb_edit_copper.`
    : isGrid ? "There is no room for a via that would join it: move what is near, take a smaller via, or draw a track to it." : "Call pcb_stitch with pattern \"grid\" to join it.";
  const problems = lone.length ? [`${count(lone.length, "piece")} of the ${net} zones still reach${lone.length === 1 ? "es" : ""} no pad of the net, the largest around ${at(middleOf(lone[0]!.bounds))} on ${lone[0]!.layer}. ${wayOut}`] : [];
  const report = {
    net, layers, via_mm: { diameter: mm(viaDiameterMm), drill: mm(viaDrillMm) }, pattern: args.pattern ?? "grid", ...(pattern.insetMm === undefined ? {} : { inset_mm: mm(pattern.insetMm) }), ...(pattern.pitchMm ? { pitch_mm: mm(pattern.pitchMm) } : {}),
    places: places.length, placed: vias.length, ...(forPieces ? { placed_for_missed_pieces: forPieces } : {}),
    left_out: { count: [...leftOut.values()].reduce((sum, row) => sum + row.count, 0),
      by_reason: [...leftOut].sort((a, b) => b[1].count - a[1].count).map(([why, row]) => ({ why, count: row.count, at_mm: listed(row.places.map(xy), 5), ...(row.what.size ? { what: listed([...row.what], 5) } : {}) })) },
    ...(lone.length ? { pieces_without_pad: listed(lone.map((pour) => ({ layer: pour.layer, around_mm: xy(middleOf(pour.bounds)) })), MAX_ROWS) } : {}),
    ...(crossed.size ? { passes_through_zones: Object.fromEntries(crossed) } : {}),
  };
  return { vias, report, problems, piecesOn };

  /** Zone copper of the net in the area that is not joined, counted on the filled board. */
  function piecesOn(shown: BoardModel): number {
    const { pours: filled, connectivity } = measuredBoard(shown);
    return new Set(filled.filter((pour) => isMeant(pour) && (!area || boxesOverlap(pour.bounds, area))).map((pour) => connectivity.componentOf.get(pour.key))).size;
  }

  /** A via for each piece of the zones that is not joined to the largest part of the net yet. */
  function joinPieces(): number {
    const before = placed.length;
    for (let last = -1; last !== placed.length;) {
      last = placed.length;
      const main = [...new Set(pours.map(groupOf))].sort((a, b) => padsIn(b) - padsIn(a))[0];
      for (const pour of inScope) {
        if (groupOf(pour) === main) continue;
        const box = area ? overlap(pour.bounds, area) : pour.bounds;
        const middle = middleOf(box);
        const step = Math.max(0.05, Math.max(box.maxX - box.minX, box.maxY - box.minY) / SEARCH_STEPS);
        for (const place of gridPoints(box, step).sort((a, b) => distanceMm(a, middle) - distanceMm(b, middle))) {
          if (!covers(pour, place) || near(standing, place, room.viaPitchMm)) continue;
          if (!copperAt(place).some((other) => isMeant(other) && groupOf(other) !== groupOf(pour))) continue;
          const copper = fit(place, () => {});
          if (!copper) continue;
          put(place, copper);
          break;
        }
      }
    }
    return placed.length - before;
  }
}

const tooMany = (amount: number): string => `That would be ${amount} vias; one call places ${MAX_VIAS} at most. Give a larger pitch_mm or an area.`;

const NOUNS = { trace: "track", via: "via", pad: "pad", hole: "hole", keepout: "keepout", "avoid-area": "keepout", zone: "zone", "new-route": "track" } as const;

const middleOf = ({ minX, minY, maxX, maxY }: Box): PcbPointMm => ({ x: (minX + maxX) / 2, y: (minY + maxY) / 2 });
const sizeOf = ({ bounds: { minX, minY, maxX, maxY } }: PourCopperItem): number => (maxX - minX) * (maxY - minY);
const overlap = (a: Box, b: Box): Box => ({ minX: Math.max(a.minX, b.minX), minY: Math.max(a.minY, b.minY), maxX: Math.min(a.maxX, b.maxX), maxY: Math.min(a.maxY, b.maxY) });

/** The places of the pattern, before anything is known about them; a circle can be turned, so it has several options. */
function placesOf(board: BoardModel, args: StitchArgs, room: CopperRoom, area: Box | null): { options: PcbPointMm[][]; pitchMm: number; insetMm?: number } {
  const { pattern = "grid", pitch_mm: pitchMm, inset_mm: insetMm, center, radius_mm: radiusMm, count: wanted } = args;
  const foreign = Object.entries({ inset_mm: "edge", center: "around", radius_mm: "around", count: "around" }).find(([key, owner]) => args[key as keyof StitchArgs] !== undefined && owner !== pattern);
  if (foreign) throw new BoardInputError(`${foreign[0]} belongs to pattern "${foreign[1]}".`);
  const checkPitch = (value: number, name: string) => {
    if (value < room.viaPitchMm - 1e-6) throw new BoardInputError(`${name} ${mm(value)} mm is too close: two vias of ${mm(room.profile.viaDiameterMm)} mm with a drill of ${mm(room.profile.viaDrillMm)} mm need ${mm(room.viaPitchMm)} mm between their centres.`);
  };
  const inside = (places: PcbPointMm[]) => area ? places.filter(({ x, y }) => x >= area.minX && x <= area.maxX && y >= area.minY && y <= area.maxY) : places;
  if (pattern === "around") {
    if (center === undefined || radiusMm === undefined || (wanted === undefined) === (pitchMm === undefined)) throw new BoardInputError("pattern \"around\" needs center, radius_mm, and either count or pitch_mm.");
    if (Array.isArray(center) && (center.length !== 2 || !center.every(Number.isFinite))) throw new BoardInputError("center is [x_mm, y_mm] or a pad such as \"U1.3\".");
    const middle = typeof center === "string" ? board.pad(center).centerMm : { x: center[0], y: center[1] };
    // As many as keep the pitch from centre to centre, straight across.
    const amount = wanted ?? (pitchMm! > 2 * radiusMm ? 1 : Math.floor(Math.PI / Math.asin(pitchMm! / 2 / radiusMm) + 1e-9));
    if (amount > MAX_VIAS) throw new BoardInputError(tooMany(amount));
    const chordMm = amount > 1 ? 2 * radiusMm * Math.sin(Math.PI / amount) : Infinity;
    checkPitch(chordMm, `${amount} vias on a circle of ${radiusMm} mm:`);
    return { options: Array.from({ length: TURNS }, (_, index) => inside(circlePoints(middle, radiusMm, amount, 2 * Math.PI * index / amount / TURNS))), pitchMm: Number.isFinite(chordMm) ? chordMm : 0 };
  }
  if (pitchMm === undefined) throw new BoardInputError("Give pitch_mm, the distance between neighbouring vias.");
  checkPitch(pitchMm, "pitch_mm");
  // A micrometre more than the least, so that no rounding takes a via below it.
  const margin = room.viaToEdgeMm + 0.001;
  if (pattern === "edge") {
    const inset = insetMm ?? margin;
    return { options: [inside(edgePoints(board.region.outer, inset, pitchMm))], pitchMm, insetMm: inset };
  }
  const inner: Box = { minX: board.box.minX + margin, minY: board.box.minY + margin, maxX: board.box.maxX - margin, maxY: board.box.maxY - margin };
  const box = area ? overlap(area, inner) : inner;
  if ((box.maxX - box.minX) * (box.maxY - box.minY) / pitchMm ** 2 > MAX_PLACES) throw new BoardInputError(`A pitch of ${pitchMm} mm gives more than ${MAX_PLACES} places. Give a larger pitch_mm or an area.`);
  return { options: [gridPoints(box, pitchMm)], pitchMm };
}
