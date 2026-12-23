import type {
  PcbBoardSettings,
  PcbCopperLayerId,
} from "../../../../../sdks";
import { netClassForNet } from "../../../../../shared/pcb-areas/net-class-resolver";
import type {
  PointNm,
  RouteSession,
  RouteToolEvent,
  RouteWidthSource,
} from "./route-tool-state";

type ClassedBoard = Pick<
  PcbBoardSettings,
  "netClasses" | "perNetClassAssignments"
>;

/** Start event for a route: class and width come from the net it starts on. */
export function routeStartEvent(input: {
  anchorNm: PointNm;
  layer: PcbCopperLayerId;
  netId: string | null;
  padId?: string;
  board: ClassedBoard;
  netNames: Readonly<Record<string, string>>;
}): Extract<RouteToolEvent, { kind: "start" }> | null {
  const netClass = netClassForNet(input.board, input.netNames, input.netId);
  if (!netClass) return null;
  return {
    kind: "start",
    anchorNm: input.anchorNm,
    layer: input.layer,
    segmentMode: "manhattan-45",
    netId: input.netId,
    netClassId: netClass.id,
    widthMm: netClass.traceWidthMm,
    ...(input.padId !== undefined ? { startPadId: input.padId } : {}),
  };
}

/**
 * A route drawn from empty space has no net until it lands on one. Give the
 * whole session that net before it is checked and stored: copper without a net
 * never closes an airwire. Widths the user picked stay; the others follow the
 * class of the net.
 */
export function adoptSessionNet(
  session: RouteSession,
  netId: string | null,
  board: ClassedBoard,
  netNames: Readonly<Record<string, string>>,
): RouteSession {
  if (session.netId !== null || netId === null) return session;
  const netClass = netClassForNet(board, netNames, netId);
  if (!netClass) return session;
  const width = (source: RouteWidthSource, current: number): number =>
    source === "netclass" ? netClass.traceWidthMm : current;
  return {
    ...session,
    netId,
    netClassId: netClass.id,
    widthMm: width(session.widthSource, session.widthMm),
    boundaries: session.boundaries.map((b) => ({
      ...b,
      prevWidthMm: width(b.prevWidthSource, b.prevWidthMm),
      ...(b.run
        ? {
            run: { ...b.run, widthMm: width(b.prevWidthSource, b.run.widthMm) },
          }
        : {}),
    })),
  };
}
