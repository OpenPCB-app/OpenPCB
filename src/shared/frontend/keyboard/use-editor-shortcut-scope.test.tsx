// @vitest-environment happy-dom
import { act, useRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEditorShortcutScope } from "./use-editor-shortcut-scope";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

function Editor({
  onDeactivate,
}: {
  onDeactivate: () => void;
}): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  useEditorShortcutScope(root, { onDeactivate });
  return (
    <>
      <div ref={root} tabIndex={-1} data-testid="canvas" />
      <div data-canvas-controls>
        <button type="button">Route</button>
        <button type="button" aria-haspopup="menu">
          Add
        </button>
        <button type="button" onClick={() => field.current?.focus()}>
          Edit width
        </button>
        <input ref={field} aria-label="Width" />
      </div>
      <button type="button">Elsewhere</button>
    </>
  );
}

async function open(onDeactivate = vi.fn()) {
  await act(async () => root.render(<Editor onDeactivate={onDeactivate} />));
  const canvas = host.querySelector<HTMLElement>("[data-testid=canvas]")!;
  canvas.focus();
  return { canvas, onDeactivate };
}

function button(name: string): HTMLButtonElement {
  return [...host.querySelectorAll("button")].find((b) => b.textContent === name)!;
}

/** `detail` is the browser's click count: 0 when a key pressed the button. */
async function click(target: HTMLElement, detail: number): Promise<void> {
  await act(async () => {
    target.focus();
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
  });
}

describe("canvas controls", () => {
  it("hand the keyboard back to the canvas after a mouse click", async () => {
    const { canvas, onDeactivate } = await open();
    await click(button("Route"), 1);
    expect(document.activeElement).toBe(canvas);
    expect(onDeactivate).not.toHaveBeenCalled();
  });

  it("keep focus for keyboard users, menus and fields a button opens", async () => {
    await open();
    await click(button("Route"), 0);
    expect(document.activeElement).toBe(button("Route"));
    await click(button("Add"), 1);
    expect(document.activeElement).toBe(button("Add"));
    await click(button("Edit width"), 1);
    expect(document.activeElement).toBe(host.querySelector("input"));
  });

  it("anything else abandons the gesture and keeps its own focus", async () => {
    const { onDeactivate } = await open();
    await click(button("Elsewhere"), 1);
    expect(onDeactivate).toHaveBeenCalled();
    expect(document.activeElement).toBe(button("Elsewhere"));
  });

  /** Chromium reports the lost focus while it removes the focused element. */
  async function loseFocus(item: HTMLElement, removed: boolean): Promise<void> {
    item.focus();
    await act(async () => {
      item.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
      if (removed) item.remove();
      else item.blur();
    });
  }

  it("keep the picked tool when its menu item unmounts, and give the canvas the focus", async () => {
    const { canvas, onDeactivate } = await open();
    await loseFocus(button("Route"), true);
    expect(onDeactivate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(canvas);
  });

  it("still abandon the gesture when the focus really leaves the editor", async () => {
    const { onDeactivate } = await open();
    await loseFocus(button("Route"), false);
    expect(onDeactivate).toHaveBeenCalled();
  });
});
