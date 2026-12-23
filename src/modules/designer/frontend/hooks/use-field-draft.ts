import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Text of an inline editor. It follows the stored value, except between the
 * user typing and committing: a refresh then keeps what was typed. Returns the
 * text, the setter that hands it back to the stored value, the setter for typed
 * input, and one that drops typed input but keeps a value still on its way.
 */
export function useFieldDraft(
  stored: string,
  ownerId: string,
): [string, (text: string) => void, (text: string) => void, () => void] {
  const [text, setText] = useState(stored);
  const typed = useRef(false);
  const owner = useRef(ownerId);
  const latest = useRef(stored);
  latest.current = stored;
  useEffect(() => {
    if (owner.current !== ownerId) typed.current = false;
    owner.current = ownerId;
    if (!typed.current) setText(stored);
  }, [ownerId, stored]);
  const settle = useCallback((next: string) => {
    typed.current = false;
    setText(next);
  }, []);
  const type = useCallback((next: string) => {
    typed.current = true;
    setText(next);
  }, []);
  const drop = useCallback(() => {
    if (typed.current) settle(latest.current);
  }, [settle]);
  return [text, settle, type, drop];
}
