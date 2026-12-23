import { useEffect, useRef, type RefObject } from "react";
import { useContextMenuStore } from "../context-menu";

/**
 * Marks toolbars and panels that act on the open canvas. Moving focus into one
 * keeps the gesture in progress, and clicking one of its buttons hands the
 * keyboard back to the canvas, so Escape and undo work right after the click.
 */
const CANVAS_CONTROLS_SELECTOR = "[data-canvas-controls]";

function ownsFocus(
  root: HTMLElement,
  target: EventTarget | null,
  ownerId?: string,
): boolean {
  if (root.contains(target as Node | null)) return true;
  if (!(target instanceof Element)) return false;
  if (target.closest(CANVAS_CONTROLS_SELECTOR)) return true;
  if (!ownerId) return false;
  return (
    target
      .closest('[role="menu"][data-shortcut-owner]')
      ?.getAttribute("data-shortcut-owner") === ownerId
  );
}

function focusCanvasRoot(root: HTMLElement, event: PointerEvent): void {
  const target = event.composedPath()[0];
  if (!(target instanceof Element) || target.tagName !== "CANVAS") return;
  // Keep the browser default focus move from stealing a newly opened menu.
  event.preventDefault();
  root.focus({ preventScroll: true });
}

/** The canvas control button a mouse click landed on, if it opens nothing. */
function clickedControl(event: MouseEvent): Element | null {
  // detail 0 is a keyboard activation: that user is still in the toolbar.
  if (event.detail === 0 || !(event.target instanceof Element)) return null;
  const button = event.target.closest("button");
  if (!button?.closest(CANVAS_CONTROLS_SELECTOR)) return null;
  return button.hasAttribute("aria-haspopup") ? null : button;
}

function subscribeScope(
  root: HTMLElement,
  ownerId: string | undefined,
  abandon: () => void,
  releaseHeldKeys: () => void,
): () => void {
  let active = true;
  const focusCanvas = (event: PointerEvent) => focusCanvasRoot(root, event);
  const focusOut = (event: FocusEvent) => {
    if (!ownsFocus(root, event.target, ownerId)) return;
    releaseHeldKeys();
    if (event.relatedTarget) {
      if (!ownsFocus(root, event.relatedTarget, ownerId)) abandon();
      return;
    }
    // Portal removal restores focus during layout cleanup after a null focusout.
    const left = event.target as Node;
    queueMicrotask(() => {
      if (!active || ownsFocus(root, document.activeElement, ownerId))
        return;
      // A picked menu item unmounts with the focus still on it. Nobody left the
      // editor, so the canvas takes the focus and the tool just picked stays on.
      if (!left.isConnected && document.activeElement === document.body)
        root.focus({ preventScroll: true });
      else abandon();
    });
  };
  const returnFocus = (event: MouseEvent) => {
    const button = clickedControl(event);
    if (!button) return;
    // After the click handler: a dialog or field it opened keeps the focus.
    queueMicrotask(() => {
      const focused = document.activeElement;
      if (active && (focused === button || focused === document.body))
        root.focus({ preventScroll: true });
    });
  };
  const visibility = () => {
    if (document.hidden) abandon();
  };
  root.addEventListener("pointerdown", focusCanvas, true);
  document.addEventListener("focusout", focusOut);
  document.addEventListener("click", returnFocus);
  window.addEventListener("blur", abandon);
  document.addEventListener("visibilitychange", visibility);
  return () => {
    active = false;
    root.removeEventListener("pointerdown", focusCanvas, true);
    document.removeEventListener("focusout", focusOut);
    document.removeEventListener("click", returnFocus);
    window.removeEventListener("blur", abandon);
    document.removeEventListener("visibilitychange", visibility);
  };
}

interface EditorScopeOptions {
  identity?: string | null;
  ownerId?: string;
  onDeactivate(): void;
  releaseHeldKeys?(): void;
}

/** Canvas controls and menus retain gestures but never acquire canvas command permission. */
export function useEditorShortcutScope(
  rootRef: RefObject<HTMLElement | null>,
  options: EditorScopeOptions,
): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const { identity, ownerId } = options;
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const release = () => optionsRef.current.releaseHeldKeys?.();
    const abandon = () => {
      release();
      const menu = useContextMenuStore.getState();
      if (ownerId && menu.ownerId === ownerId) menu.closeMenu();
      optionsRef.current.onDeactivate();
    };
    const unsubscribe = subscribeScope(root, ownerId, abandon, release);
    return () => {
      unsubscribe();
      abandon();
    };
  }, [rootRef, identity, ownerId]);
}
