import {
  AppError,
  NotFoundError,
  ValidationError,
} from "../../../../core/contracts/errors";
import type { ModuleRouterHandle } from "../../../../core/contracts/modules/backend-module";
import type {
  DesignerBatchCommandsCommand,
  DesignerPcbProjection,
  PcbCopperLayerId,
  PcbPointMm,
  RatsnestEndpoint,
} from "../../../../sdks/designer";
import { CANCEL_GRACE_MS } from "../../../../shared/drc/worker/protocol";
import { boardCopperRecords } from "../../../../shared/pcb-connectivity/board-connectivity";
import {
  buildBoardRegion,
  regionContainsPoint,
} from "../../../../shared/pcb-geometry/board-region";
import type {
  AutorouteBlocker,
  AutorouteBlockerKind,
  AutorouteConnectionRecord,
  AutorouteRefusal,
  AutorouteRequest,
  AutorouteResult,
  AutorouteUnroutedReason,
} from "../../../../shared/pcb-routing/autoroute";
import { runAutorouteOnWorker } from "../../../../shared/pcb-routing/autoroute/autoroute-worker-client";
import { routeCommands } from "../../../../shared/pcb-routing/autoroute/route-commands";
import type { DesignEventBus } from "../design-events";

/**
 * Fetch in Node gives up on an answer after 300 s, and the proof that follows
 * the search needs its share of that.
 */
const MAX_TIME_LIMIT_S = 240;

export interface RouteProposal {
  /** Head revision of the board the command was worked out for. */
  revision: number;
  /** Null when nothing changes. */
  command: DesignerBatchCommandsCommand | null;
  /** Of the connections that were open before. */
  routed: number;
  failed: RouteFailure[];
  /** Names of the nets whose existing tracks are laid anew. */
  relaidNets: string[];
}

export interface RouteFailure {
  netId: string;
  netName: string;
  /** Pad names such as "R1.2". */
  from: string;
  to: string;
  reason: AutorouteUnroutedReason | "part-not-on-board";
  /** With `part-not-on-board`: the parts that have to be placed first. */
  partsToPlace: string[];
  stuckAt: PcbPointMm & { layer: PcbCopperLayerId | null };
  blockedBy: RouteBlocker[];
  /** With `pad-enclosed`: the pad that no track leaves. */
  enclosedPad: string | null;
  /** With `pad-enclosed`: what the way out of the pad has room for. */
  exit: { widthMm: number; widestMm: number } | null;
}

export interface RouteBlocker {
  kind: AutorouteBlockerKind;
  /** The pad of a part, as "R1.2"; null for everything else. */
  pad: string | null;
  netName: string | null;
  at: PcbPointMm & { layer: PcbCopperLayerId | null };
}

export interface RouteProposalDeps {
  loadProjection: (designId: string) => Promise<DesignerPcbProjection | null>;
  designEvents: DesignEventBus;
  parseJsonBody: <T>(req: Request) => Promise<T>;
  success: (data: unknown) => Response;
}

/**
 * The local autorouter for the board editor. It stores nothing: the answer holds
 * the one command that the editor sends for the revision given with it.
 */
export function registerRouteProposalRoute(
  router: ModuleRouterHandle,
  { loadProjection, designEvents, parseJsonBody, success }: RouteProposalDeps,
): void {
  router.post(
    "/designs/:designId/pcb/route-proposal",
    async ({ params, req }) => {
      const designId = params.getOrThrow("designId");
      const request = parseRequest(await parseJsonBody<unknown>(req));
      const projection = await loadProjection(designId);
      if (!projection) {
        throw new NotFoundError(`Design '${designId}' not found`);
      }
      const content = boardContent(projection);
      const current = async (): Promise<DesignerPcbProjection | null> => {
        const now = await loadProjection(designId);
        return now && boardContent(now) === content ? now : null;
      };

      // Nobody can use the result once the client left or the board changed.
      const stop = new AbortController();
      const cancel = (): void => stop.abort();
      req.signal.addEventListener("abort", cancel, { once: true });
      if (req.signal.aborted) cancel();
      const unsubscribe = designEvents.subscribe((event) => {
        if (event.designId !== designId) return;
        void current().then((board) => {
          if (!board) cancel();
        }, cancel);
      });
      try {
        const result = await runAutorouteOnWorker(
          { projection, request },
          { signal: stop.signal, discardGraceMs: CANCEL_GRACE_MS },
        );
        if (result.refusals.length > 0) {
          throw new ValidationError(
            result.refusals.map((r) => refusalText(projection, r)).join(" "),
          );
        }
        const board = await current();
        if (!board) throw boardChanged();
        return success(describeProposal(board, result));
      } catch (error) {
        if (req.signal.aborted) return new Response(null, { status: 499 });
        throw stop.signal.aborted ? boardChanged() : error;
      } finally {
        unsubscribe();
        req.signal.removeEventListener("abort", cancel);
      }
    },
  );
}

function boardChanged(): AppError {
  return new AppError(
    "The board changed while it was being routed. Nothing was routed.",
    409,
    "Board Changed",
    "https://openpcb.dev/problems/designer/board-changed",
    { code: "BOARD_CHANGED" },
  );
}

function parseRequest(raw: unknown): AutorouteRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ValidationError("Request body must be an object");
  }
  const { netIds, mayRemove, timeLimitS } = raw as Record<string, unknown>;
  if (
    netIds !== undefined &&
    !(
      Array.isArray(netIds) &&
      netIds.length > 0 &&
      netIds.every((id) => typeof id === "string" && id.length > 0)
    )
  ) {
    throw new ValidationError("netIds must be a non-empty array of net ids");
  }
  if (mayRemove !== undefined && typeof mayRemove !== "boolean") {
    throw new ValidationError("mayRemove must be a boolean");
  }
  if (
    timeLimitS !== undefined &&
    !(
      typeof timeLimitS === "number" &&
      timeLimitS > 0 &&
      timeLimitS <= MAX_TIME_LIMIT_S
    )
  ) {
    throw new ValidationError(
      `timeLimitS must be a number above 0 and at most ${MAX_TIME_LIMIT_S}`,
    );
  }
  return {
    connections: netIds
      ? { kind: "nets", netIds: [...new Set(netIds)], openOnly: true }
      : { kind: "all" },
    ...(mayRemove ? { ripUp: "all" as const } : {}),
    ...(timeLimitS === undefined ? {} : { timeLimitMs: timeLimitS * 1000 }),
  };
}

/**
 * Everything a route depends on. The revision also counts changes of the view,
 * such as another active layer, and those must not void a run.
 */
function boardContent(projection: DesignerPcbProjection): string {
  return JSON.stringify({
    ...projection,
    revision: null,
    board: {
      ...projection.board,
      viewState: null,
      activeLayer: null,
      visibleLayers: null,
      displayMode: null,
      updatedAt: null,
    },
  });
}

function refusalText(
  { netNames }: DesignerPcbProjection,
  { code, message, netId }: AutorouteRefusal,
): string {
  if (code === "board-outline-invalid") {
    return "The board outline is open or crosses itself. Repair the outline, then route again.";
  }
  const named = netId
    ? message.replaceAll(netId, netNames[netId] ?? netId)
    : message;
  return `${named}.`;
}

function describeProposal(
  board: DesignerPcbProjection,
  result: AutorouteResult,
): RouteProposal {
  const name = (netId: string): string => board.netNames[netId] ?? netId;
  const commands = routeCommands(board, result);
  const open = new Set(board.ratsnest.map(connectionKey));
  const describeFailure = failureDescriber(board);
  return {
    revision: board.revision,
    command: commands.length > 0 ? { type: "batch_commands", commands } : null,
    routed: result.connections.filter(
      (c) => c.status === "routed" && open.has(connectionKey(c)),
    ).length,
    failed: result.connections
      .filter((c) => c.status === "unrouted")
      .map(describeFailure),
    relaidNets: result.rippedNetIds.map(name).sort(),
  };
}

function endpointKey(end: RatsnestEndpoint): string {
  return end.kind === "pad"
    ? `${end.placementId}|${end.padNumber}`
    : end.freePadId;
}

function connectionKey({
  from,
  to,
}: {
  from: RatsnestEndpoint;
  to: RatsnestEndpoint;
}): string {
  return `${endpointKey(from)} ${endpointKey(to)}`;
}

function failureDescriber(
  board: DesignerPcbProjection,
): (connection: AutorouteConnectionRecord) => RouteFailure {
  const references = new Map(board.placements.map((p) => [p.id, p.reference]));
  const region = buildBoardRegion(
    board.board.outline,
    board.board.cutouts ?? [],
  );
  const centers = new Map<string, PcbPointMm[]>();
  for (const { anchor, center } of boardCopperRecords({
    ...board,
    layerCount: board.board.layerCount,
    padNetIds: new Map(Object.entries(board.padNets ?? {})),
  }).pads) {
    const key = endpointKey(anchor);
    centers.set(key, [...(centers.get(key) ?? []), center]);
  }
  const padName = (key: string): string => {
    const cut = key.indexOf("|");
    if (cut < 0) return "Free pad";
    const placementId = key.slice(0, cut);
    return `${references.get(placementId) ?? placementId}.${key.slice(cut + 1)}`;
  };
  const isOffBoard = (end: RatsnestEndpoint): boolean => {
    const at = centers.get(endpointKey(end)) ?? [];
    return at.length > 0 && !at.some((p) => regionContainsPoint(region, p));
  };
  const describeBlocker = (blocker: AutorouteBlocker): RouteBlocker => ({
    kind: blocker.kind,
    pad: blocker.id.includes("|") ? padName(blocker.id) : null,
    netName: blocker.netId
      ? (board.netNames[blocker.netId] ?? blocker.netId)
      : null,
    at: { ...blocker.positionMm, layer: blocker.layer },
  });

  return ({ netId, from, to, reason, blockers, reachedMm, exit }) => {
    const waiting = [from, to].filter(isOffBoard);
    const partsToPlace = waiting.flatMap((end) =>
      end.kind === "pad" ? (references.get(end.placementId) ?? []) : [],
    );
    const pad = centers.get(endpointKey(waiting[0] ?? from))![0]!;
    const blocker = blockers?.[0];
    const stuckAt =
      waiting.length > 0 || !(reachedMm || blocker)
        ? { ...pad, layer: null }
        : (reachedMm ?? { ...blocker!.positionMm, layer: blocker!.layer });
    const distance = (end: RatsnestEndpoint): number =>
      Math.min(
        ...(centers.get(endpointKey(end)) ?? []).map((p) =>
          Math.hypot(p.x - stuckAt.x, p.y - stuckAt.y),
        ),
      );
    const nearest = distance(from) <= distance(to) ? from : to;
    return {
      netId,
      netName: board.netNames[netId] ?? netId,
      from: padName(endpointKey(from)),
      to: padName(endpointKey(to)),
      reason: waiting.length > 0 ? "part-not-on-board" : reason!,
      partsToPlace: [...new Set(partsToPlace)],
      stuckAt,
      blockedBy: (blockers ?? []).map(describeBlocker),
      enclosedPad:
        reason === "pad-enclosed" ? padName(endpointKey(nearest)) : null,
      exit: exit ? { widthMm: exit.widthMm, widestMm: exit.widestMm } : null,
    };
  };
}
