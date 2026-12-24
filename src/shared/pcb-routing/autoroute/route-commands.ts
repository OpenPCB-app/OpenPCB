import type {
  DesignerBatchableCommand,
  DesignerPcbCommitRouteCommand,
  DesignerPcbProjection,
} from "../../../sdks/designer";
import { netClassForNet } from "../../pcb-areas/net-class-resolver";
import type { AutorouteResult } from "./types";

/**
 * A result as designer commands, to be sent as one batch: what has to go first,
 * then all new copper in one command, so that it is judged as a whole. Empty
 * when the run changed nothing.
 */
export function routeCommands(
  { board, netNames }: Pick<DesignerPcbProjection, "board" | "netNames">,
  result: AutorouteResult,
): DesignerBatchableCommand[] {
  const netClassId = (netId: string | null): string =>
    (netClassForNet(board, netNames, netId) ?? board.netClasses[0]!).id;
  const commit: DesignerPcbCommitRouteCommand = {
    type: "pcb_commit_route",
    traces: result.traces.map((trace) => ({
      layer: trace.layer,
      pointsNm: trace.pointsNm,
      widthMm: trace.widthMm,
      netId: trace.netId,
      netClassId: netClassId(trace.netId),
      segmentMode: trace.segmentMode,
    })),
    vias: result.vias.map((via) => ({
      centerMm: via.centerMm,
      netId: via.netId,
      netClassId: netClassId(via.netId),
      diameterMmOverride: via.diameterMm,
      drillMmOverride: via.drillMm,
      fromLayer: via.fromLayer,
      toLayer: via.toLayer,
      viaType: via.viaType,
    })),
  };
  return [
    ...result.removedTraceIds.map((traceId) => ({
      type: "pcb_delete_trace" as const,
      traceId,
    })),
    ...result.removedViaIds.map((viaId) => ({
      type: "pcb_delete_via" as const,
      viaId,
    })),
    ...(commit.traces.length + commit.vias.length > 0 ? [commit] : []),
  ];
}
