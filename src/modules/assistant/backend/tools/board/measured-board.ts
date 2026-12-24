import { resolveDiffPairsFull, type ResolvedDiffPair } from "../../../../../shared/drc/diff-pair-resolver";
import { BoardInputError, type BoardModel } from "./board-model";
import { ReviewBoard } from "./review-board";

/** A board with its filled zones, its joined copper and the lengths of its nets, as the design rule check sees them. */
export const measuredBoard = (board: BoardModel): ReviewBoard => new ReviewBoard(board, null, { currentsA: new Map(), temperatureRiseC: null, limits: {} });

/** By the name of the pair, or of one of its nets. */
export function pairOf(board: BoardModel, name: string): ResolvedDiffPair {
  const { pairs } = resolveDiffPairsFull(board.pcb.board.diffPairs, board.pcb.netNames);
  const wanted = name.trim().toLowerCase();
  const found = pairs.find((item) => item.name.toLowerCase() === wanted) ?? pairs.find((item) => [item.pNetId, item.nNetId].some((id) => board.netName(id)!.toLowerCase() === wanted));
  if (found) return found;
  throw new BoardInputError(`No differential pair ${name}. ${pairs.length ? `This board has: ${pairs.slice(0, 20).map((item) => item.name).join(", ")}. ` : ""}Set one up with pcb_set_rules.`);
}
