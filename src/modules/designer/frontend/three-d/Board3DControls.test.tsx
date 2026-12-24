import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, afterEach, expect, test, vi } from "vitest";
import { Board3DControls } from "./Board3DControls";

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());

const render = () =>
  renderToStaticMarkup(
    <Board3DControls
      cameraPreset="iso"
      onPreset={() => {}}
      display={{ components: true, silkscreen: true, labels: true, grid: true }}
      onToggleDisplay={() => {}}
      boardColor="green"
      onBoardColor={() => {}}
      scene="studio-dark"
      onScene={() => {}}
      transparency={0}
      onTransparency={() => {}}
      board={{ widthMm: 100, heightMm: 80, layerCount: 2, thicknessMm: 1.6, parts: 12 }}
      onSnapshot={() => {}}
    />,
  );

test("shows only values the board has, and no control that does nothing", () => {
  const html = render();
  expect(html).toContain("100.0 × 80.0");
  expect(html).toContain("1.6");
  for (const placeholder of ["—", "FPS", "Zoom", "oming soon", 'disabled=""'])
    expect(html).not.toContain(placeholder);
});

test("takes its colours from the theme and names every swatch", () => {
  const html = render();
  expect(html).not.toMatch(/(?:slate|violet)-\d/);
  for (const name of ["Matte green", "White", "Light and background"])
    expect(html).toContain(`aria-label="${name}"`);
});
