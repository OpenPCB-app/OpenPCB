import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactElement,
} from "react";
import type {
  DesignerCommandEnvelope,
  DesignerPcbProjection,
  PcbBoardSettings,
  PcbDesignRules,
  PcbLengthMatchGroup,
  PcbNetClass,
} from "../../../../sdks";
import { createDesignerApi } from "../api";
import { PcbDesignRulesDialog } from "../components/PcbDesignRulesDialog";
import { dispatchFailureMessage } from "./dispatch-failure";

export interface PcbDesignRulesSaveInput {
  designRules: PcbDesignRules;
  netClasses: PcbNetClass[];
  boardThicknessMm: number;
  perNetClassAssignments: Record<string, string>;
  lengthMatchGroups: PcbLengthMatchGroup[];
}

export interface UsePcbDesignRulesDialogOptions {
  backendURL?: string | null;
  moduleId: string;
  designId: string | null;
  /** Command-log session id — one per surface that can open the dialog. */
  sessionId: string;
  /** Supplies `board` + `netNames` + the base revision on open; `null` disables. */
  projection: DesignerPcbProjection | null;
  /** Runs after the command is accepted (refresh + re-run DRC). */
  onSaved?: () => void | Promise<void>;
}

export interface UsePcbDesignRulesDialogResult {
  /** Opens the dialog; a no-op without a design + projection. */
  open: () => void;
  /** True while the dialog can be opened (design + projection present). */
  available: boolean;
  /** Render this somewhere in the tree; `null` while closed. */
  dialog: ReactElement | null;
}

const RULES_CHANGED =
  "Design rules were changed elsewhere after you opened this dialog. Your " +
  "values are kept: save again to replace the newer rules, or close and " +
  "reopen to start from them.";

/** The part of the board this dialog overwrites. */
function editedRules(board: PcbBoardSettings): string {
  return JSON.stringify([
    board.designRules,
    board.netClasses,
    board.boardThicknessMm ?? null,
    board.perNetClassAssignments ?? {},
    board.lengthMatchGroups ?? [],
  ]);
}

/**
 * Single owner of the "Edit design rules" dialog state + save path. Both the
 * DRC view and the PCB Board properties open it, and both must dispatch the
 * identical `pcb_set_design_rules` command — duplicating the envelope would let
 * the two drift.
 */
export function usePcbDesignRulesDialog({
  backendURL,
  moduleId,
  designId,
  sessionId,
  projection,
  onSaved,
}: UsePcbDesignRulesDialogOptions): UsePcbDesignRulesDialogResult {
  const api = useMemo(
    () => createDesignerApi({ backendURL, moduleId }),
    [backendURL, moduleId],
  );
  // `form` filled the dialog; `base` is the newest board the user knows about.
  // A live refresh must not move either: it would discard what was typed, or
  // let newer rules be overwritten unseen.
  const [opened, setOpened] = useState<{
    form: DesignerPcbProjection;
    base: DesignerPcbProjection;
  } | null>(null);
  useEffect(() => setOpened(null), [designId]);

  const handleSave = useCallback(
    async (next: PcbDesignRulesSaveInput): Promise<void> => {
      if (!designId || !opened) return;
      const send = (baseRevision: number) => {
        const envelope: DesignerCommandEnvelope = {
          commandId: crypto.randomUUID(),
          sessionId,
          aggregateId: designId,
          baseRevision,
          issuedAt: Date.now(),
          command: {
            type: "pcb_set_design_rules",
            designRules: next.designRules,
            netClasses: next.netClasses,
            boardThicknessMm: next.boardThicknessMm,
            perNetClassAssignments: next.perNetClassAssignments,
            lengthMatchGroups: next.lengthMatchGroups,
          },
        };
        return api.dispatch(designId, envelope);
      };
      let result = await send(opened.base.revision);
      if (!result.ok && result.code === "REVISION_CONFLICT") {
        const latest = await api.getPcbProjection(designId);
        if (editedRules(latest.board) !== editedRules(opened.base.board)) {
          setOpened({ form: opened.form, base: latest });
          throw new Error(RULES_CHANGED);
        }
        // Only something these rules do not touch changed.
        result = await send(latest.revision);
      }
      if (!result.ok) {
        throw new Error(dispatchFailureMessage("Design rules", result));
      }
      await onSaved?.();
    },
    [api, designId, onSaved, opened, sessionId],
  );

  const available = Boolean(designId && projection);

  const dialog = opened ? (
    <PcbDesignRulesDialog
      open
      board={opened.form.board}
      netNames={opened.form.netNames}
      onClose={() => setOpened(null)}
      onSave={handleSave}
    />
  ) : null;

  const open = useCallback(
    () => setOpened(projection && { form: projection, base: projection }),
    [projection],
  );

  return { open, available, dialog };
}
