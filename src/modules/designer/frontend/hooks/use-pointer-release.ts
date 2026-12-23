import { useEffect, useRef } from "react";

/**
 * Ends a canvas pointer session whose release the canvas never sees: over
 * another element, outside the window, or taken over by the system.
 */
export function usePointerRelease(
  active: boolean,
  finish: () => void,
  cancel: () => void,
): void {
  const latest = useRef({ finish, cancel });
  latest.current = { finish, cancel };
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Deferred so a release the canvas does handle has already ended the session.
    const release = () => {
      timer ??= setTimeout(() => latest.current.finish(), 0);
    };
    const move = (event: PointerEvent) => {
      if (event.buttons === 0) release();
    };
    const lost = () => latest.current.cancel();
    window.addEventListener("pointerup", release);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointercancel", lost);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointercancel", lost);
    };
  }, [active]);
}
