import type { DesignerCommand } from "../../../../sdks";

/** The board size a command sets, if it sets one. */
export function boardSizeOf(
  command: DesignerCommand,
): { widthMm: number; heightMm: number } | null {
  if (command.type === "pcb_set_board_outline") return command.outline;
  if (command.type !== "pcb_set_board_settings") return null;
  const { widthMm, heightMm } = command;
  return widthMm !== undefined && heightMm !== undefined
    ? { widthMm, heightMm }
    : null;
}
