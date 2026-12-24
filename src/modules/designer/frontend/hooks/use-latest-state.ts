import {
  useCallback,
  useRef,
  useState,
  type RefObject,
  type SetStateAction,
} from "react";

/**
 * State whose newest value a handler can read at once, from the ref. Pointer moves are
 * rendered late and together; a release that reads the rendered value ends a drag one
 * step behind the pointer, or not at all.
 */
export function useLatestState<T>(
  initial: T,
): [T, (next: SetStateAction<T>) => void, RefObject<T>] {
  const [state, setState] = useState(initial);
  const latest = useRef(initial);
  const set = useCallback((next: SetStateAction<T>) => {
    latest.current =
      typeof next === "function"
        ? (next as (previous: T) => T)(latest.current)
        : next;
    setState(latest.current);
  }, []);
  return [state, set, latest];
}
