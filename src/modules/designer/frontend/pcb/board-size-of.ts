import type { DesignerCommand } from "../../../../sdks";

/** The board size a command sets, if it sets one. */
export function boardSizeOf(
  command: DesignerCommand,
): { widthMm: number; heightMm: number } | null {
  if (command.type === "pcb_set_board_outline") return command.outline;
  return command.type === "pcb_set_board_settings" ? command : null;
}
