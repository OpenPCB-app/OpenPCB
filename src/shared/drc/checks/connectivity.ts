import type { RatsnestEndpoint, RatsnestSegment } from "../../../sdks/designer";
import type { PadCopperItem } from "../../pcb-connectivity/copper-items";
import {
  ratsnestFromConnectivity,
  ratsnestNetIds,
} from "../../pcb-connectivity/ratsnest";
import type { DrcContext } from "../drc-context";
import type { DrcViolationDraft } from "../types";

/**
 * Unconnected-net check. DRC DERIVES ITS OWN RATSNEST (contract 06 §1) from the
 * context's connectivity result and copper records rather than trusting the
 * caller-supplied `projection.ratsnest`: the report must be a pure function of
 * the projection, and the ratsnest is the MST over exactly the graph — pads,
 * free pads, traces, vias and the pour islands `pourResults()` already filled —
 * that every other check in this run reasons about. One model, one fill, so a
 * remaining airwire here can never describe a different board than the shorts
 * and opens reported next to it.
 *
 * One violation per net (NET_SHORT_CIRCUIT for diff-net overlap is emitted by
 * the clearance check). Contract:
 * docs/pcb-hardening/01-connectivity-contract.md.
 */
export function checkConnectivity(ctx: DrcContext): DrcViolationDraft[] {
  const out: DrcViolationDraft[] = [];
  const padNetIds = new Map(Object.entries(ctx.projection.padNets ?? {}));
  const ratsnest = ratsnestFromConnectivity({
    items: ctx.copperItems(),
    result: ctx.connectivity(),
    records: ctx.copperRecords,
    netNames: new Map(Object.entries(ctx.netNames)),
    netClasses: ctx.netClasses,
    ...(ctx.projection.board.perNetClassAssignments !== undefined
      ? {
          perNetClassAssignments:
            ctx.projection.board.perNetClassAssignments,
        }
      : {}),
    netIds: ratsnestNetIds({
      padNetIds,
      freePads: ctx.projection.freePads,
    }),
  });

  const byNet = new Map<string, RatsnestSegment[]>();
  for (const seg of ratsnest) {
    const list = byNet.get(seg.netId);
    if (list) list.push(seg);
    else byNet.set(seg.netId, [seg]);
  }
  for (const [netId, segs] of byNet) {
    const name = ctx.netNames[netId] ?? netId;
    const first = segs[0]!;
    out.push({
      code: "UNCONNECTED_NET",
      message: `Net "${name}" is not fully routed (${segs.length} airwire${segs.length > 1 ? "s" : ""} remaining): ${openEnds(ctx, segs)}`,
      anchors: [{ kind: "net", netId }],
      locationMm: {
        x: (first.fromMm.x + first.toMm.x) / 2,
        y: (first.fromMm.y + first.toMm.y) / 2,
      },
    });
  }
  unjoinedPinPads(ctx, out);
  return out;
}

/** A message names this many airwires; the board shows the others. */
const MAX_NAMED_AIRWIRES = 3;

function openEnds(ctx: DrcContext, segs: readonly RatsnestSegment[]): string {
  const name = (end: RatsnestEndpoint): string =>
    end.kind === "pad"
      ? `${ctx.placementReference(end.placementId)}.${end.padNumber}`
      : "a free pad";
  const named = segs
    .slice(0, MAX_NAMED_AIRWIRES)
    .map((seg) => `${name(seg.from)} to ${name(seg.to)}`)
    .join(", ");
  const more = segs.length - MAX_NAMED_AIRWIRES;
  return more > 0 ? `${named} and ${more} more` : named;
}

/** Total order on pad shapes, so the marker does not follow the input order. */
function compareShapes(a: PadCopperItem, b: PadCopperItem): number {
  return (
    a.center.x - b.center.x ||
    a.center.y - b.center.y ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

/**
 * Pads that share a number are ONE ratsnest node, because in most parts the
 * lead frame joins them (contract 01 §2). The board then depends on the part:
 * a regulator tab or a shield leg can stay bare without an airwire. This names
 * such pads, once per part, as soon as copper reaches one of them; before that
 * the pin is simply unrouted and UNCONNECTED_NET says so. Pads joined by a
 * pour, or touching each other, are joined.
 */
function unjoinedPinPads(ctx: DrcContext, out: DrcViolationDraft[]): void {
  const { components, componentOf } = ctx.connectivity();
  const keysOf = new Map(components.map((c) => [c.id, c.itemKeys]));
  const pins = new Map<
    string,
    { placementId: string; padNumber: string; shapes: PadCopperItem[] }
  >();
  for (const item of ctx.copperItems()) {
    // Null-net items are unassigned pads, or the separate faces of a pad with
    // no plated hole, which the structural check reports.
    if (item.kind !== "pad" || item.netId === null) continue;
    if (item.anchor.kind !== "pad") continue;
    const { placementId, padNumber } = item.anchor;
    const key = JSON.stringify([placementId, padNumber]);
    const pin = pins.get(key) ?? { placementId, padNumber, shapes: [] };
    pin.shapes.push(item);
    pins.set(key, pin);
  }

  const byPlacement = new Map<
    string,
    { padNumbers: string[]; bare: PadCopperItem[]; shapes: PadCopperItem[] }
  >();
  for (const { placementId, padNumber, shapes } of pins.values()) {
    const joined = new Set(shapes.map((s) => componentOf.get(s.key) ?? s.key));
    if (joined.size < 2) continue;
    const own = new Set(shapes.map((s) => s.key));
    const isBare = (shape: PadCopperItem): boolean => {
      const id = componentOf.get(shape.key);
      return id === undefined || keysOf.get(id)!.every((key) => own.has(key));
    };
    const bare = shapes.filter(isBare);
    if (bare.length === shapes.length) continue;
    const part = byPlacement.get(placementId) ?? {
      padNumbers: [],
      bare: [],
      shapes: [],
    };
    part.padNumbers.push(padNumber);
    part.bare.push(...bare);
    part.shapes.push(...shapes);
    byPlacement.set(placementId, part);
  }

  for (const [placementId, part] of byPlacement) {
    const reference =
      ctx.placements.find((p) => p.id === placementId)?.reference ??
      placementId;
    const numbers = [...part.padNumbers].sort();
    const at = [...(part.bare.length > 0 ? part.bare : part.shapes)].sort(
      compareShapes,
    )[0]!;
    out.push({
      code: "PIN_PADS_NOT_JOINED",
      message: `Pads numbered ${numbers.join(", ")} of ${reference} are not all joined by copper — connect them, or waive this if the part joins them inside`,
      anchors: [
        { kind: "placement", placementId },
        ...numbers.map(
          (padNumber) => ({ kind: "pad", placementId, padNumber }) as const,
        ),
      ],
      locationMm: at.center,
    });
  }
}
