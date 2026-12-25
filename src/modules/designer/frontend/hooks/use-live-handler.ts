import { useRef } from "react";
import type { InteractionHandler } from "../../../../shared/frontend/canvas/interaction";

/**
 * A handler that never changes and always calls the newest one. The canvas is a React
 * root of its own and gets new props after the editor has rendered; a press that comes
 * in between would act on the state before the last press or key.
 */
export function useLiveHandler(newest: InteractionHandler): InteractionHandler {
  const ref = useRef(newest);
  ref.current = newest;
  return useRef<InteractionHandler>({
    onPointerDown: (event) => ref.current.onPointerDown?.(event),
    onPointerMove: (event) => ref.current.onPointerMove?.(event),
    onPointerUp: (event) => ref.current.onPointerUp?.(event),
    onPointerLeave: () => ref.current.onPointerLeave?.(),
    onContextMenu: (event) => ref.current.onContextMenu?.(event),
    onDragEnter: (event) => ref.current.onDragEnter?.(event),
    onDragOver: (event) => ref.current.onDragOver?.(event),
    onDragLeave: () => ref.current.onDragLeave?.(),
    onDrop: (event) => ref.current.onDrop?.(event),
  }).current;
}
