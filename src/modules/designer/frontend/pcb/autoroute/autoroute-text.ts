import type {
  RouteBlocker,
  RouteFailure,
} from "../../../backend/routing/route-proposal";
import { sortedNames, type AutorouteScope } from "./autoroute-scope";

const MAX_LISTED = 3;

const count = (n: number, noun: string): string =>
  `${n} ${noun}${n === 1 ? "" : "s"}`;
const verb = (n: number, one: string, many: string): string =>
  n === 1 ? one : many;

function list(names: readonly string[]): string {
  const more = names.length - MAX_LISTED;
  const shown =
    more > 1 ? [...names.slice(0, MAX_LISTED), `${more} more`] : [...names];
  const last = shown.pop() ?? "";
  return shown.length > 0 ? `${shown.join(", ")} and ${last}` : last;
}

/** What the button will route, or null when nothing is open there. */
export function scopeText({
  netIds,
  netNames,
  connections,
}: AutorouteScope): string | null {
  if (connections === 0) return null;
  if (!netIds) {
    return connections === 1
      ? "1 open connection"
      : `All ${connections} open connections`;
  }
  const open = count(connections, "open connection");
  return netIds.length === 1
    ? `Net ${netNames[0]}: ${open}`
    : `${netIds.length} nets of the selection: ${open}`;
}

/** Why there is nothing to route. */
export function nothingOpenText({ netIds, isWired }: AutorouteScope): string {
  if (!isWired) {
    return "There is nothing to connect yet. Add parts and wires in the schematic first.";
  }
  return netIds
    ? "Everything in the selection is routed. Clear the selection to route the whole board."
    : "Every connection on this board is routed.";
}

export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Why connections of the scope will stay open whatever the router does. */
export function waitingText({
  partsToPlace,
  waiting,
  connections,
}: AutorouteScope): string | null {
  if (waiting === 0) return null;
  const isAll = waiting === connections;
  if (partsToPlace.length === 0) {
    return `${count(waiting, "connection")} ${verb(waiting, "ends", "end")} on a pad beside the board. Move the pad onto the board first.`;
  }
  const parts = `${list(partsToPlace)} still ${verb(partsToPlace.length, "lies", "lie")} beside the board`;
  const them = verb(partsToPlace.length, "it", "them");
  return isAll
    ? `${parts}. Place ${them} on the board first.`
    : `${parts}. Place ${them} first, or ${count(waiting, "connection")} will stay open.`;
}

export function resultText(routed: number, total: number): string {
  if (total === 0) return "Nothing was open";
  if (routed < total) {
    return `${routed} of ${count(total, "connection")} routed`;
  }
  return total === 1
    ? "The connection is routed"
    : `All ${total} connections routed`;
}

export function relaidText(netNames: readonly string[]): string | null {
  return netNames.length > 0
    ? `Existing tracks of ${list(netNames)} were laid anew.`
    : null;
}

export interface FailureRow {
  key: string;
  title: string;
  text: string;
  /** The net to light up; null for a row about several. */
  netId: string | null;
  place: RouteFailure["stuckAt"] | null;
}

/**
 * One row per connection that stayed open. Parts beside the board and a run
 * that ran out of time are one reason for many connections, so one row each.
 */
export function failureRows(
  failures: readonly RouteFailure[],
  mayRemove: boolean,
): FailureRow[] {
  const because = (reason: RouteFailure["reason"]): RouteFailure[] =>
    failures.filter((failure) => failure.reason === reason);
  const rows: FailureRow[] = [];
  const waiting = because("part-not-on-board");
  if (waiting.length > 0) {
    const parts = sortedNames(waiting.flatMap((f) => f.partsToPlace));
    const them = verb(parts.length || 1, "it", "them");
    rows.push({
      key: "place",
      title: `${list(parts) || "A pad"} ${verb(parts.length || 1, "lies", "lie")} beside the board`,
      text: `${count(waiting.length, "connection")} ${verb(waiting.length, "waits", "wait")} for ${them}. Place ${them} on the board, then route again.`,
      netId: null,
      place: waiting[0]!.stuckAt,
    });
  }
  const late = because("time-limit").length;
  if (late > 0) {
    rows.push({
      key: "time",
      title: "Time ran out",
      text: `${count(late, "connection")} ${verb(late, "is", "are")} still open. Route again to go on.`,
      netId: null,
      place: null,
    });
  }
  for (const failure of failures) {
    const { netId, netName, from, to, stuckAt, reason } = failure;
    if (reason === "part-not-on-board" || reason === "time-limit") continue;
    rows.push({
      key: `${netId} ${from} ${to}`,
      title: `${from} to ${to} (${netName})`,
      text: reasonText(failure, mayRemove),
      netId,
      place: stuckAt,
    });
  }
  return rows;
}

function reasonText(
  { reason, blockedBy, enclosedPad, exit }: RouteFailure,
  mayRemove: boolean,
): string {
  const names = [...new Set(blockedBy.map(blockerName))].slice(0, 2);
  const blockers = names.join(" and ");
  const mayHelpToRemove =
    !mayRemove &&
    blockedBy.some(({ kind }) => kind === "trace" || kind === "via");
  switch (reason) {
    case "pad-enclosed":
      if (exit && exit.widestMm >= exit.widthMm) {
        return `The router's grid misses the narrow way out of ${enclosedPad}. Draw this track by hand.`;
      }
      if (exit && exit.widestMm > 0 && !mayHelpToRemove) {
        return `${enclosedPad} has room for a ${mm(exit.widestMm)} mm track, but this net needs ${mm(exit.widthMm)} mm. Make room, or make the track thinner in the net class.`;
      }
      return `No track gets out of ${enclosedPad}${blockers ? `: ${blockers} ${verb(names.length, "is", "are")} too close` : ""}. ${
        mayHelpToRemove
          ? "Let existing tracks be laid anew, or make room."
          : "Make room around it."
      }`;
    case "no-path":
      return `${blockers ? capital(blockers) : "Something"} ${verb(names.length || 1, "closes", "close")} the way. ${
        mayHelpToRemove
          ? "Let existing tracks be laid anew, or make room."
          : "Make room there, or add copper layers."
      }`;
    case "congested":
      return "Other new tracks need the same space. Move parts apart, or add copper layers.";
    case "plane-cut":
      return `A track here would cut ${blockers || "a zone"} apart. Make the zone larger, or move the parts.`;
    case "refused-by-drc":
      return "The track that fits here breaks a design rule. Make more room.";
    case "layer-not-allowed":
      return "The pad has no copper that a track can reach. Check the footprint.";
    default:
      return "The track that was found does not reach the pad. Draw this one by hand.";
  }
}

const mm = (value: number): string => String(Math.round(value * 1000) / 1000);
const capital = (text: string): string =>
  text.charAt(0).toUpperCase() + text.slice(1);

function blockerName({ kind, pad, netName }: RouteBlocker): string {
  switch (kind) {
    case "trace":
      return `a track of ${netName ?? "no net"}`;
    case "via":
      return `a via of ${netName ?? "no net"}`;
    case "new-route":
      return `the new track of ${netName}`;
    case "pad":
      return pad ? `pad ${pad}` : "a pad";
    case "hole":
      return pad ? `the hole of ${pad}` : "a hole";
    case "zone":
      return `the ${netName ?? "copper"} zone`;
    case "board-edge":
      return "the board edge";
    default:
      return "a keepout";
  }
}
