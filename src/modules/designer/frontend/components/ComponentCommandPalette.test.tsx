// @vitest-environment happy-dom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LibraryComponent } from "../../../../sdks";
import { ComponentCommandPalette } from "./ComponentCommandPalette";

// The canvas text primitives fetch their font index on import.
vi.hoisted(() => vi.stubGlobal("fetch", () => new Promise(() => undefined)));

let host: HTMLDivElement;
let root: Root;
const focusCanvas = vi.fn();
const picked = vi.fn();

function Palette({ replacing }: { replacing?: string }) {
  const [open, setOpen] = useState(true);
  return (
    <ComponentCommandPalette
      open={open}
      onOpenChange={setOpen}
      onSelect={(id) => {
        picked(id);
        setOpen(false);
      }}
      focusCanvas={focusCanvas}
      replacing={replacing}
      searchComponents={async () => [{ id: "c1", name: "Resistor", tags: [] } as unknown as LibraryComponent]}
      loadDefaultComponents={async () => ({ groups: [] })}
      fetchPlacementDetail={() => new Promise(() => undefined)}
      fetchAvailableTags={async () => []}
    />
  );
}
// Longer than the pause in typing after which the dialog searches.
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 300))));
const open = async (replacing?: string) => {
  await act(async () => root.render(<Palette key={replacing} replacing={replacing} />));
  await settle();
};
const input = () => document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
const search = async (text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
};
const press = async (key: string) => {
  await act(async () => {
    input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await settle();
};

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("the canvas gets the keyboard with the part that was picked", async () => {
  await open();
  await search("res");
  await press("Enter");
  expect(picked).toHaveBeenCalledWith("c1");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(focusCanvas).toHaveBeenCalledTimes(1);
});

it("the keyboard goes back to where it was when nothing is placed", async () => {
  await open();
  await press("Escape");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await open("R1");
  await search("res");
  await press("Enter");
  expect(picked).toHaveBeenCalledWith("c1");
  expect(focusCanvas).not.toHaveBeenCalled();
});
