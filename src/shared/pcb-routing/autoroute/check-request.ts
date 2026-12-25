import { regionContainsPoint } from "../../pcb-geometry/board-region";
import { endpointKey, type BoardState } from "./board-state";
import { areaPoints } from "./obstacles";
import type { Wanted } from "./pass";
import type { AutorouteRefusal, AutorouteRequest } from "./types";
import { openJoins } from "./zone-damage";

/** What is wrong with the request itself, before any rule is looked up. */
export function refusalsFor(
  board: BoardState,
  request: AutorouteRequest,
): AutorouteRefusal[] {
  const out: AutorouteRefusal[] = [];
  const refuse = (
    code: AutorouteRefusal["code"],
    message: string,
    netId?: string,
  ): void => {
    out.push({ code, message, ...(netId !== undefined ? { netId } : {}) });
  };
  if (board.ctx.outlineInvalid) {
    refuse("board-outline-invalid", "The board outline is not a valid contour");
  }
  const netIds = new Set(
    board.ctx.pads.flatMap((p) => (p.netId === null ? [] : [p.netId])),
  );
  const checkNets = (ids: readonly string[] | undefined): void => {
    for (const id of ids ?? []) {
      if (!netIds.has(id)) refuse("unknown-net", `No pad is on net ${id}`, id);
    }
  };
  const { connections, ripUp } = request;
  if (connections.kind === "nets") checkNets(connections.netIds);
  if (connections.kind === "pads") {
    for (const { from, to } of connections.pairs) {
      const a = board.netOf(from);
      const b = board.netOf(to);
      for (const [end, net] of [
        [from, a],
        [to, b],
      ] as const) {
        if (net === null) {
          refuse("unknown-pad", `${endpointKey(end)} is not a pad with a net`);
        }
      }
      if (a !== null && b !== null && a !== b) {
        refuse(
          "pads-on-different-nets",
          `${endpointKey(from)} is on ${a}, ${endpointKey(to)} on ${b}`,
        );
      }
    }
  }
  if (ripUp && ripUp !== "all") checkNets(ripUp.netIds);
  const checkLayers = (layers: readonly string[] | undefined): void => {
    for (const layer of layers ?? []) {
      if (!board.layers.some((l) => l === layer)) {
        refuse("unknown-layer", `${layer} is not a copper layer of this board`);
      }
    }
    if (layers?.length === 0) refuse("unknown-layer", "No layer is allowed");
  };
  checkLayers(request.layers);
  for (const area of request.avoidAreas ?? []) {
    checkLayers(area.layers);
    const points = areaPoints(area);
    if (
      points.length < 3 ||
      points.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))
    ) {
      refuse("invalid-area", "An avoid area needs three finite points");
    }
  }
  for (const [name, value, least] of [
    ["widthMm", request.widthMm, Number.MIN_VALUE],
    ["viaDiameterMm", request.viaDiameterMm, Number.MIN_VALUE],
    ["viaDrillMm", request.viaDrillMm, Number.MIN_VALUE],
    ["timeLimitMs", request.timeLimitMs, 0],
    ["planeCostFactor", request.planeCostFactor, 0],
    ["viaCostMm", request.viaCostMm, 0],
  ] as const) {
    if (value !== undefined && !(Number.isFinite(value) && value >= least)) {
      refuse("invalid-value", `${name} ${value} is not usable`);
    }
  }
  for (const [index, p] of (request.waypointsMm ?? []).entries()) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      refuse("invalid-value", "A waypoint is not a finite point");
    } else if (
      !board.ctx.outlineInvalid &&
      !regionContainsPoint(board.ctx.boardRegion, p)
    ) {
      out.push({
        code: "waypoint-outside-board",
        message: `Waypoint ${index} at (${p.x}, ${p.y}) is not on the board`,
        waypointIndex: index,
      });
    }
  }
  return out;
}

/** The joins the request asks for, and those of them that exist already. */
export function select(
  board: BoardState,
  request: AutorouteRequest,
): { wanted: Wanted[]; connected: Wanted[] } {
  const excluded = new Set(request.excludeNetIds ?? []);
  const { connections } = request;
  if (connections.kind === "pads") {
    const pairs = connections.pairs
      .map(({ from, to }) => ({ netId: board.netOf(from)!, from, to }))
      .filter((w) => !excluded.has(w.netId));
    const open = new Set(openJoins(board, pairs));
    return {
      wanted: pairs.filter((w) => open.has(w)),
      connected: pairs.filter((w) => !open.has(w)),
    };
  }
  const chosen =
    connections.kind === "nets" ? new Set(connections.netIds) : null;
  const wanted = board.airwires.filter(
    (a) => !excluded.has(a.netId) && (chosen?.has(a.netId) ?? true),
  );
  const connected: Wanted[] = [];
  const openNets = new Set(wanted.map((w) => w.netId));
  for (const netId of chosen ?? []) {
    if (openNets.has(netId) || excluded.has(netId)) continue;
    const pins = board
      .copperOf(netId)
      .groups.flatMap((g) => g.pads)
      .flatMap((p) =>
        p.anchor.kind === "pad" || p.anchor.kind === "freePad"
          ? [p.anchor]
          : [],
      );
    const from = pins[0];
    // A net of one pin has nothing to connect.
    const to = pins.find((pin) => endpointKey(pin) !== endpointKey(from!));
    if (from && to) connected.push({ netId, from, to });
  }
  return { wanted, connected };
}
