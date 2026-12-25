/**
 * Pixel-sized text for backend pictures, drawn with the silkscreen stroke font
 * so that no font file has to ship.
 */
import {
  GLYPH_ADVANCE,
  hasGlyph,
  GLYPH_CAP_HEIGHT,
  textToStrokes,
} from "../pcb/artwork/stroke-font";
import type { RasterCanvas, Rgb } from "./raster-canvas";

/** The silk font is as wide as it is tall; labels need less width than that. */
const CONDENSE = 0.8;
/** Blank grid units after the last glyph's ink. */
const TRAILING_UNITS = GLYPH_ADVANCE - 4;
const STROKE_RATIO = 0.15;
const MIN_STROKE_PX = 1.1;
const HALO_PX = 1.8;

export interface RasterTextOptions {
  /** Cap height in pixels. */
  sizePx: number;
  color: Rgb;
  /** Horizontal anchor in the reading direction; default `center`. */
  align?: "left" | "center" | "right";
  /** Turned a quarter left, so that it reads from bottom to top. */
  vertical?: boolean;
  /** Drawn around the glyphs to separate them from what is below. */
  halo?: Rgb;
}

/** Split `~{RESET}/A0` (KiCad's active-low markup) into text and barred runs. */
function overbars(source: string): {
  text: string;
  bars: Array<[from: number, to: number]>;
} {
  const bars: Array<[number, number]> = [];
  let text = "";
  // Keep unsupported labels distinguishable in offline review pictures.
  // Expand before measuring so bars and alignment still follow the ink.
  let rest = Array.from(source.normalize("NFC"), (ch) => hasGlyph(ch) || ch === "~" || ch === "{" || ch === "}"
    ? ch : `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join("");
  for (let m; (m = /~\{([^{}]*)\}/.exec(rest)); ) {
    text += rest.slice(0, m.index);
    if (m[1]!.length > 0) bars.push([text.length, text.length + m[1]!.length]);
    text += m[1]!;
    rest = rest.slice(m.index + m[0].length);
  }
  return { text: text + rest, bars };
}

export function rasterTextWidth(source: string, sizePx: number): number {
  const { text } = overbars(source);
  if (text.length === 0) return 0;
  const units = text.length * GLYPH_ADVANCE - TRAILING_UNITS;
  return (units * CONDENSE * sizePx) / GLYPH_CAP_HEIGHT;
}

/**
 * Draw one line of text whose cap box is centred vertically on `y`. `~{TEXT}`
 * is drawn as TEXT with a bar over it.
 */
export function drawRasterText(
  canvas: RasterCanvas,
  source: string,
  x: number,
  y: number,
  options: RasterTextOptions,
): void {
  const { text, bars } = overbars(source);
  const { sizePx, vertical = false, align = "center" } = options;
  const width = rasterTextWidth(source, sizePx);
  const shift = align === "left" ? 0 : align === "right" ? -width : -width / 2;
  const advance = (GLYPH_ADVANCE * sizePx) / GLYPH_CAP_HEIGHT;
  const strokes = textToStrokes(text, {
    originMm: { x: 0, y: 0 },
    sizeMm: sizePx,
    rotationDeg: 0,
    mirror: false,
    justify: "left",
    anchorY: "middle",
  });
  for (const [from, to] of bars) {
    const y = sizePx * 0.5 + Math.max(2, sizePx * 0.28);
    strokes.push([
      { x: from * advance, y },
      { x: (to - TRAILING_UNITS / GLYPH_ADVANCE) * advance, y },
    ]);
  }
  const lines = strokes.map((line) =>
    line.flatMap((p) => {
      const along = p.x * CONDENSE + shift;
      return vertical ? [x - p.y, y - along] : [x + along, y - p.y];
    }),
  );
  const strokePx = Math.max(MIN_STROKE_PX, STROKE_RATIO * sizePx);
  if (options.halo !== undefined) {
    for (const line of lines) canvas.stroke(line, strokePx + 2 * HALO_PX);
    canvas.fill(options.halo, 0.85);
  }
  for (const line of lines) canvas.stroke(line, strokePx);
  canvas.fill(options.color);
}
