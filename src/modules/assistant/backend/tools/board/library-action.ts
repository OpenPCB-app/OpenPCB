import type { AiToolResult } from "agentkit/contracts";
import type { AiToolExecutionContext } from "agentkit/core";
import { AppError } from "../../../../../core/contracts/errors";
import { argumentFingerprint } from "../../agentkit/native-identity";
import { isValidActionId } from "../action-id";
import { refusal, type BoardToolDeps } from "./board-edit";
import { BoardInputError } from "./board-model";

/** The library belongs to no design; its action_ids are kept apart from those of designs under this name. */
const LIBRARY_SCOPE = "library";

export const LIBRARY_EDIT_PROPERTIES = {
  dry_run: { type: "boolean" as const, description: "Check everything and return the same result, store nothing." },
  action_id: { type: "string" as const, description: "Makes a retry safe: <verb>_<key>_<suffix>, e.g. create_AP2112K_1." },
};

export interface LibraryAction {
  /** Component of the first run, when this call repeats it. */
  doneFor: string | null;
  /** Only once the call has passed every check, so that a refused one can be sent again, corrected, under the same key. */
  reserve(componentId: string): void;
}

/** What makes the retry of a library edit safe; the answer to give instead when the action_id belongs to another edit. */
export function libraryAction(deps: BoardToolDeps, context: AiToolExecutionContext, toolName: string, input: unknown): LibraryAction | AiToolResult {
  const { action_id: wanted, dry_run: isTrial } = input as { action_id?: string; dry_run?: boolean };
  const actionId = wanted?.trim();
  if (actionId && !isValidActionId(actionId)) throw new BoardInputError("Malformed action_id. Write <verb>_<key>_<suffix>, e.g. create_AP2112K_1.");
  const { chatId } = context;
  if (!actionId || !chatId || isTrial) return { doneFor: null, reserve: () => {} };
  const argumentsNow = argumentFingerprint(input);
  const earlier = deps.contextStore?.getAction(deps.actorScope, chatId, actionId);
  if (earlier && (earlier.toolName !== toolName || earlier.argumentFingerprint !== argumentsNow)) {
    return refusal(context, "OPERATION_IDENTITY_CONFLICT", `Nothing was changed. This action_id was already used by ${earlier.toolName} with other arguments. Use a new one.`);
  }
  return {
    doneFor: earlier?.proposalId ?? null,
    reserve: (componentId) => deps.contextStore?.reserveAction({ actorScope: deps.actorScope, chatId, actionId, designId: LIBRARY_SCOPE, toolName, argumentFingerprint: argumentsNow, proposalId: componentId }),
  };
}

/** Why the library does not take it, and what became of the call. */
export function libraryRefusal(context: AiToolExecutionContext, error: unknown, outcome: string): AiToolResult {
  if (!(error instanceof AppError)) throw error;
  return refusal(context, String(error.extras?.code ?? "invalid_arguments"), `${error.message.replace(/\.?$/, ".")} ${outcome}`);
}
