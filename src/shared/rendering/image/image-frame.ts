/**
 * What the board and the schematic picture share: the window and its scale,
 * the border with axis labels, the legend line, free-space bookkeeping for
 * labels, and numbered markers.
 */
import {
  drawRasterText,
  encodePng,
  MAX_COORD_PX,
  RasterCanvas,
  rasterTextWidth,
  type Rgb,
} from "../raster";

/** Vision models scale larger pictures down to about this edge length. */
export const DEFAULT_LONGEST_EDGE_PX = 1568;
export const MAX_LONGEST_EDGE_PX = 2576;
export const MIN_LONGEST_EDGE_PX = 320;
/** A window side outside this range is a unit mistake, not a request. */
const MIN_AREA_SIDE_MM = 0.5;
const MAX_AREA_SIDE_MM = 2000;

const BORDER_LEFT_PX = 52;
const BORDER_RIGHT_PX = 14;
const BORDER_BOTTOM_PX = 30;
const HEADER_LINE_PX = 22;
const HEADER_PAD_PX = 8;
/** A long thin board still gets a picture with room for labels around it. */
const MIN_PLOT_ASPECT = 0.3;
const MIN_GRID_PX = 80;
const AXIS_TEXT_PX = 10;
const HEADER_TEXT_PX = 11;
/** A legend that needs more of the height than this is not drawn. */
const MAX_HEADER_SHARE = 0.25;

/** A request that cannot be drawn. The message is meant for the caller. */
export class RenderImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RenderImageError";
  }
}

export interface ImageAreaMm {
  minXMm: number;
  minYMm: number;
  maxXMm: number;
  maxYMm: number;
}

/**
 * The model area of the WHOLE picture, border included, so that
 * `xPx = (x - minXMm) / mmPerPx` (`(maxXMm - x) / mmPerPx` when mirrored) and
 * `yPx = (maxYMm - y) / mmPerPx`. The model's Y points up.
 */
export interface ImageFrame extends ImageAreaMm {
  mmPerPx: number;
  mirrored: boolean;
}

export interface ImageLegendEntry {
  label: string;
  /** `#rrggbb`. */
  color: string;
}

export interface RenderedImage {
  png: Uint8Array;
  widthPx: number;
  heightPx: number;
  frame: ImageFrame;
  /** One sentence on what is shown and which way round. */
  caption: string;
  legend: ImageLegendEntry[];
  /** What was left out or could not be labelled, one sentence each. */
  omitted: string[];
}

/** A picture before it is written as PNG: RGB, 3 bytes a pixel. */
export interface DrawnImage extends Omit<RenderedImage, "png"> {
  pixels: Uint8Array;
}

export function encoded({ pixels, ...image }: DrawnImage): RenderedImage {
  return { ...image, png: encodePng(image.widthPx, image.heightPx, pixels) };
}

/**
 * A numbered pointer to a place, for DRC and ERC findings. Markers with short
 * labels that would lie on top of each other share one badge, such as "4-9".
 */
export interface ImageMarker {
  xMm: number;
  yMm: number;
  /** Text in the badge; the position in the list (from 1) by default. */
  label?: string;
  severity?: "error" | "warning" | "info";
}

const MARKER_COLORS: Record<NonNullable<ImageMarker["severity"]>, Rgb> = {
  error: 0xff2bd6,
  warning: 0xffa61a,
  info: 0x6fc3ff,
};
/** The most severe first: it gives a shared badge its colour. */
const SEVERITIES = ["error", "warning", "info"] as const;
const BADGE_TEXT_PX = 11;
const BADGE_RADIUS_PX = 11;
/** Rings closer than this cannot be told apart. */
const MARKER_MERGE_PX = 9;
/** Longer labels are words, which keep a badge of their own. */
const MAX_SHARED_LABEL = 4;
const MAX_BADGE_TEXT = 16;

interface MarkerGroup {
  x: number;
  y: number;
  labels: string[];
  severity: NonNullable<ImageMarker["severity"]>;
  shared: boolean;
}

export interface ImageTheme {
  border: Rgb;
  text: Rgb;
  frameLine: Rgb;
  grid: Rgb;
  gridAlpha: number;
}

export function colorHex(color: Rgb): string {
  return `#${color.toString(16).padStart(6, "0")}`;
}

/** `amount` 0 gives `a`, 1 gives `b`. */
export function mixColor(a: Rgb, b: Rgb, amount: number): Rgb {
  let out = 0;
  for (const shift of [16, 8, 0]) {
    const ca = (a >> shift) & 255;
    const cb = (b >> shift) & 255;
    out |= Math.round(ca + (cb - ca) * amount) << shift;
  }
  return out;
}

export function counted(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

/** Join labels for one place, runs of whole numbers shortened: "1,2", "4-9". */
export function joinNumbers(labels: readonly string[]): string {
  const unique = [...new Set(labels)];
  const isNumber = (text: string): boolean => /^\d{1,9}$/.test(text);
  const numbers = unique
    .filter(isNumber)
    .map(Number)
    .sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < numbers.length; ) {
    let end = i;
    while (numbers[end + 1] === numbers[end]! + 1) end += 1;
    if (end - i >= 2) out.push(`${numbers[i]}-${numbers[end]}`);
    else out.push(...numbers.slice(i, end + 1).map(String));
    i = end + 1;
  }
  return [...out, ...unique.filter((text) => !isNumber(text))].join(",");
}

/** `text`, cut with ".." when it is wider than `roomPx`. */
function shortenedText(text: string, sizePx: number, roomPx: number): string {
  if (rasterTextWidth(text, sizePx) <= roomPx) return text;
  let cut = text;
  while (cut.length > 1 && rasterTextWidth(`${cut}..`, sizePx) > roomPx) {
    cut = cut.slice(0, -1);
  }
  return `${cut}..`;
}

/** Growing bounds; ignores anything that is not a finite point. */
export class AreaBuilder {
  private minX = Infinity;
  private minY = Infinity;
  private maxX = -Infinity;
  private maxY = -Infinity;

  add(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < this.minX) this.minX = x;
    if (y < this.minY) this.minY = y;
    if (x > this.maxX) this.maxX = x;
    if (y > this.maxY) this.maxY = y;
  }

  addArea(area: ImageAreaMm): void {
    this.add(area.minXMm, area.minYMm);
    this.add(area.maxXMm, area.maxYMm);
  }

  build(): ImageAreaMm | null {
    if (this.minX > this.maxX) return null;
    return {
      minXMm: this.minX,
      minYMm: this.minY,
      maxXMm: this.maxX,
      maxYMm: this.maxY,
    };
  }
}

export function growArea(area: ImageAreaMm, byMm: number): ImageAreaMm {
  return {
    minXMm: area.minXMm - byMm,
    minYMm: area.minYMm - byMm,
    maxXMm: area.maxXMm + byMm,
    maxYMm: area.maxYMm + byMm,
  };
}

export function isFiniteArea(area: ImageAreaMm): boolean {
  return [area.minXMm, area.minYMm, area.maxXMm, area.maxYMm].every(
    Number.isFinite,
  );
}

export function areaContains(area: ImageAreaMm, x: number, y: number): boolean {
  return (
    x >= area.minXMm && x <= area.maxXMm && y >= area.minYMm && y <= area.maxYMm
  );
}

export function areasOverlap(a: ImageAreaMm, b: ImageAreaMm): boolean {
  return (
    a.minXMm <= b.maxXMm &&
    a.maxXMm >= b.minXMm &&
    a.minYMm <= b.maxYMm &&
    a.maxYMm >= b.minYMm
  );
}

/** The part of `a` inside `b`; the two must overlap. */
export function commonArea(a: ImageAreaMm, b: ImageAreaMm): ImageAreaMm {
  return {
    minXMm: Math.max(a.minXMm, b.minXMm),
    minYMm: Math.max(a.minYMm, b.minYMm),
    maxXMm: Math.min(a.maxXMm, b.maxXMm),
    maxYMm: Math.min(a.maxYMm, b.maxYMm),
  };
}

/** The automatic window can be too large to draw; the caller then narrows it. */
export function isDrawableArea(area: ImageAreaMm): boolean {
  return (
    area.maxXMm - area.minXMm <= MAX_AREA_SIDE_MM &&
    area.maxYMm - area.minYMm <= MAX_AREA_SIDE_MM
  );
}

export function checkedArea(area: ImageAreaMm): ImageAreaMm {
  const { minXMm, minYMm, maxXMm, maxYMm } = area;
  if (![minXMm, minYMm, maxXMm, maxYMm].every(Number.isFinite)) {
    throw new RenderImageError(
      "areaMm needs four finite numbers: minXMm, minYMm, maxXMm, maxYMm.",
    );
  }
  if (!(maxXMm > minXMm) || !(maxYMm > minYMm)) {
    throw new RenderImageError(
      `areaMm is empty: x runs from ${minXMm} to ${maxXMm} and y from ${minYMm} to ${maxYMm}. Each maximum must be larger than its minimum.`,
    );
  }
  const width = maxXMm - minXMm;
  const height = maxYMm - minYMm;
  if (Math.min(width, height) < MIN_AREA_SIDE_MM) {
    throw new RenderImageError(
      `areaMm is ${width} x ${height} mm; each side must be at least ${MIN_AREA_SIDE_MM} mm.`,
    );
  }
  if (!isDrawableArea(area)) {
    throw new RenderImageError(
      `areaMm is ${width} x ${height} mm; each side must be at most ${MAX_AREA_SIDE_MM} mm.`,
    );
  }
  return area;
}

export function checkedLongestEdge(longestEdgePx: number | undefined): number {
  const value = longestEdgePx ?? DEFAULT_LONGEST_EDGE_PX;
  if (
    !Number.isInteger(value) ||
    value < MIN_LONGEST_EDGE_PX ||
    value > MAX_LONGEST_EDGE_PX
  ) {
    throw new RenderImageError(
      `longestEdgePx must be a whole number from ${MIN_LONGEST_EDGE_PX} to ${MAX_LONGEST_EDGE_PX}, got ${value}.`,
    );
  }
  return value;
}

function decimalText(value: number, decimals: number): string {
  const text = value.toFixed(decimals);
  // "-0" reads as a different line than the origin.
  return Number(text) === 0 ? (0).toFixed(decimals) : text;
}

const LABEL_CELL_PX = 4;

/** Which parts of the picture are already taken, on a coarse grid. */
export class LabelSpace {
  static readonly TEXT = 1;
  static readonly SHAPE = 2;
  private readonly cols: number;
  private readonly cells: Uint8Array;

  constructor(
    widthPx: number,
    heightPx: number,
    private readonly plot: PlotBox,
  ) {
    this.cols = Math.ceil(widthPx / LABEL_CELL_PX) + 1;
    this.cells = new Uint8Array(
      this.cols * (Math.ceil(heightPx / LABEL_CELL_PX) + 1),
    );
  }

  /** Is the box inside the plot and free of everything in `avoid`? */
  isFree(box: PlotBox, avoid: number): boolean {
    const { plot } = this;
    if (!isBoxInside(box, plot)) return false;
    return !this.visit(box, (i) => (this.cells[i]! & avoid) !== 0);
  }

  take(box: PlotBox, kind: number): void {
    const { plot } = this;
    this.visit(
      {
        x0: Math.max(plot.x0, box.x0),
        y0: Math.max(plot.y0, box.y0),
        x1: Math.min(plot.x1, box.x1),
        y1: Math.min(plot.y1, box.y1),
      },
      (i) => {
        this.cells[i] = this.cells[i]! | kind;
        return false;
      },
    );
  }

  private visit(box: PlotBox, stop: (index: number) => boolean): boolean {
    const x1 = Math.floor(box.x1 / LABEL_CELL_PX);
    const y1 = Math.floor(box.y1 / LABEL_CELL_PX);
    for (let y = Math.floor(box.y0 / LABEL_CELL_PX); y <= y1; y += 1) {
      for (let x = Math.floor(box.x0 / LABEL_CELL_PX); x <= x1; x += 1) {
        if (stop(y * this.cols + x)) return true;
      }
    }
    return false;
  }
}

/** Pixel box, Y down. */
export interface PlotBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export function isBoxInside(box: PlotBox, outer: PlotBox): boolean {
  return (
    box.x0 >= outer.x0 &&
    box.y0 >= outer.y0 &&
    box.x1 <= outer.x1 &&
    box.y1 <= outer.y1
  );
}

/** Place the legend in the header; a label wider than the picture is cut. */
function legendRows(
  title: string,
  legend: readonly ImageLegendEntry[],
  widthPx: number,
): Array<{ label: string; color: string; x: number; row: number }> {
  let x = HEADER_PAD_PX + rasterTextWidth(title, HEADER_TEXT_PX) + 24;
  let row = 0;
  return legend.map(({ label: fullLabel, color }) => {
    const label = shortenedText(
      fullLabel,
      HEADER_TEXT_PX,
      widthPx - 2 * HEADER_PAD_PX - 20,
    );
    const need = 20 + rasterTextWidth(label, HEADER_TEXT_PX);
    if (x + need > widthPx - HEADER_PAD_PX && x > HEADER_PAD_PX) {
      x = HEADER_PAD_PX;
      row += 1;
    }
    const at = { label, color, x, row };
    x += need + 20;
    return at;
  });
}

/** A canvas with a scaled model window in the middle and a labelled border. */
export class ImagePlot {
  readonly canvas: RasterCanvas;
  readonly plot: PlotBox;
  readonly frame: ImageFrame;
  /** The model area inside the border. */
  readonly area: ImageAreaMm;
  readonly labels: LabelSpace;
  /** `false` when the legend would have taken too much of the picture. */
  readonly legendDrawn: boolean;
  /** One point of each shape refused for its coordinates. */
  private readonly unusable = new Set<object>();
  private readonly pxPerMm: number;
  private readonly gridMm: number;
  private readonly originXPx: number;

  constructor(
    requested: ImageAreaMm,
    longestEdgePx: number,
    private readonly options: {
      mirrored: boolean;
      title: string;
      legend: readonly ImageLegendEntry[];
      theme: ImageTheme;
    },
  ) {
    const { title, legend, mirrored, theme } = options;
    const width = requested.maxXMm - requested.minXMm;
    const height = requested.maxYMm - requested.minYMm;
    const freeW = longestEdgePx - BORDER_LEFT_PX - BORDER_RIGHT_PX;
    let headerPx = 0;
    let plotW = freeW;
    let plotH = 0;
    let mmPerPx = 0;
    let legendDrawn = legend.length > 0;
    // The header can wrap once the picture's width is known, and a taller
    // header can narrow the picture again, until the number of rows settles.
    for (let rows = 0, settled = false; !settled; ) {
      headerPx = HEADER_PAD_PX + HEADER_LINE_PX * (1 + rows);
      const freeH = longestEdgePx - headerPx - BORDER_BOTTOM_PX;
      mmPerPx = Math.max(width / freeW, height / freeH);
      const minSide = Math.round(Math.min(freeW, freeH) * MIN_PLOT_ASPECT);
      plotW = Math.min(freeW, Math.max(minSide, Math.round(width / mmPerPx)));
      plotH = Math.min(freeH, Math.max(minSide, Math.round(height / mmPerPx)));
      const needed = legendDrawn
        ? (legendRows(
            title,
            legend,
            plotW + BORDER_LEFT_PX + BORDER_RIGHT_PX,
          ).at(-1)?.row ?? 0)
        : 0;
      const share = (HEADER_LINE_PX * (1 + needed)) / longestEdgePx;
      if (share > MAX_HEADER_SHARE) {
        legendDrawn = false;
        rows = 0;
      } else if (needed > rows) {
        rows = needed;
      } else {
        settled = true;
      }
    }
    this.legendDrawn = legendDrawn;
    const widthPx = plotW + BORDER_LEFT_PX + BORDER_RIGHT_PX;
    const heightPx = headerPx + plotH + BORDER_BOTTOM_PX;
    this.plot = {
      x0: BORDER_LEFT_PX,
      y0: headerPx,
      x1: BORDER_LEFT_PX + plotW,
      y1: headerPx + plotH,
    };
    this.pxPerMm = 1 / mmPerPx;

    const midX = (requested.minXMm + requested.maxXMm) / 2;
    const midY = (requested.minYMm + requested.maxYMm) / 2;
    this.area = {
      minXMm: midX - (plotW * mmPerPx) / 2,
      minYMm: midY - (plotH * mmPerPx) / 2,
      maxXMm: midX + (plotW * mmPerPx) / 2,
      maxYMm: midY + (plotH * mmPerPx) / 2,
    };
    const leftMm = (mirrored ? BORDER_RIGHT_PX : BORDER_LEFT_PX) * mmPerPx;
    const rightMm = (mirrored ? BORDER_LEFT_PX : BORDER_RIGHT_PX) * mmPerPx;
    this.frame = {
      minXMm: this.area.minXMm - leftMm,
      minYMm: this.area.minYMm - BORDER_BOTTOM_PX * mmPerPx,
      maxXMm: this.area.maxXMm + rightMm,
      maxYMm: this.area.maxYMm + headerPx * mmPerPx,
      mmPerPx,
      mirrored,
    };
    this.originXPx = mirrored
      ? this.frame.maxXMm * this.pxPerMm
      : -this.frame.minXMm * this.pxPerMm;
    let step = 10 ** Math.floor(Math.log10(MIN_GRID_PX * mmPerPx));
    for (const factor of [2, 2.5, 2]) {
      if (step * this.pxPerMm >= MIN_GRID_PX) break;
      step *= factor;
    }
    this.gridMm = step;

    this.canvas = new RasterCanvas(widthPx, heightPx, theme.border);
    this.labels = new LabelSpace(widthPx, heightPx, this.plot);
    this.clipToPlot();
  }

  clipToPlot(): void {
    const { x0, y0, x1, y1 } = this.plot;
    this.canvas.setClip(x0, y0, x1, y1);
  }

  xPx(xMm: number): number {
    return this.originXPx + (this.frame.mirrored ? -xMm : xMm) * this.pxPerMm;
  }

  yPx(yMm: number): number {
    return (this.frame.maxYMm - yMm) * this.pxPerMm;
  }

  lengthPx(mm: number): number {
    return mm * this.pxPerMm;
  }

  boxPx(area: ImageAreaMm): PlotBox {
    const xa = this.xPx(area.minXMm);
    const xb = this.xPx(area.maxXMm);
    return {
      x0: Math.min(xa, xb),
      y0: this.yPx(area.maxYMm),
      x1: Math.max(xa, xb),
      y1: this.yPx(area.minYMm),
    };
  }

  // ------------------------------------------------- shapes in model mm

  /**
   * A shape with a coordinate that is not a usable number is left out alone;
   * in the canvas it would take the rest of the current path with it.
   */
  private isUsable(
    points: ReadonlyArray<{ x: number; y: number }>,
    sizePx = 0,
  ): boolean {
    let usable = Math.abs(sizePx) < MAX_COORD_PX / 2;
    for (const p of points) {
      usable &&=
        Math.abs(this.xPx(p.x)) < MAX_COORD_PX / 2 &&
        Math.abs(this.yPx(p.y)) < MAX_COORD_PX / 2;
    }
    if (!usable && points[0]) this.unusable.add(points[0]);
    return usable;
  }

  /** What the picture lacks for a reason of its own, for `omitted`. */
  omissions(): string[] {
    const out: string[] = [];
    if (this.unusable.size > 0) {
      out.push(
        `${counted(this.unusable.size, "shape")} with unusable coordinates or sizes not drawn.`,
      );
    }
    if (!this.legendDrawn && this.options.legend.length > 0) {
      out.push(
        "The colour legend did not fit into the picture; read it from the returned legend.",
      );
    }
    return out;
  }

  addRing(ring: ReadonlyArray<{ x: number; y: number }>): void {
    if (ring.length < 3 || !this.isUsable(ring)) return;
    this.canvas.moveTo(this.xPx(ring[0]!.x), this.yPx(ring[0]!.y));
    for (let i = 1; i < ring.length; i += 1) {
      this.canvas.lineTo(this.xPx(ring[i]!.x), this.yPx(ring[i]!.y));
    }
    this.canvas.closePath();
  }

  addDisc(center: { x: number; y: number }, radiusMm: number): void {
    if (!this.isUsable([center], this.lengthPx(radiusMm))) return;
    this.canvas.circle(
      this.xPx(center.x),
      this.yPx(center.y),
      this.lengthPx(radiusMm),
    );
  }

  /** `minPx` keeps thin lines visible at small scales. */
  addLine(
    points: ReadonlyArray<{ x: number; y: number }>,
    widthMm: number,
    minPx: number,
  ): void {
    if (!this.isUsable(points, this.lengthPx(widthMm))) return;
    this.canvas.stroke(
      this.toPx(points),
      Math.max(minPx, this.lengthPx(widthMm)),
    );
  }

  /** Diagonal lines across the inside of a ring. */
  addHatch(
    ring: ReadonlyArray<{ x: number; y: number }>,
    spacingPx: number,
    widthPx: number,
  ): void {
    if (ring.length < 3 || !this.isUsable(ring)) return;
    const xy = this.toPx(ring);
    const { x0, y0, x1, y1 } = this.plot;
    const last = Math.floor((x1 + y1) / spacingPx);
    for (let k = Math.ceil((x0 + y0) / spacingPx); k <= last; k += 1) {
      // On one hatch line x + y is constant.
      const sum = k * spacingPx;
      const cuts: number[] = [];
      for (let i = 0; i < ring.length; i += 1) {
        const j = (i + 1) % ring.length;
        const from = xy[2 * i]! + xy[2 * i + 1]! - sum;
        const to = xy[2 * j]! + xy[2 * j + 1]! - sum;
        if (from < 0 === to < 0) continue;
        const t = from / (from - to);
        cuts.push(xy[2 * i]! + (xy[2 * j]! - xy[2 * i]!) * t);
      }
      cuts.sort((a, b) => a - b);
      for (let i = 0; i + 1 < cuts.length; i += 2) {
        const a = cuts[i]!;
        const b = cuts[i + 1]!;
        this.canvas.stroke([a, sum - a, b, sum - b], widthPx);
      }
    }
  }

  addDashedLine(
    a: { x: number; y: number },
    b: { x: number; y: number },
    widthPx: number,
    dashPx: number,
    gapPx: number,
  ): void {
    if (!this.isUsable([a, b])) return;
    const [x0, y0, x1, y1] = this.toPx([a, b]) as [
      number,
      number,
      number,
      number,
    ];
    const length = Math.hypot(x1 - x0, y1 - y0);
    const ux = length > 0 ? (x1 - x0) / length : 0;
    const uy = length > 0 ? (y1 - y0) / length : 0;
    // Dashes far outside a zoomed window would only cost time.
    const reach = this.canvas.width + this.canvas.height;
    const toStart = Math.hypot(
      x0 - this.canvas.width / 2,
      y0 - this.canvas.height / 2,
    );
    const period = dashPx + gapPx;
    const skip = Math.max(0, Math.floor((toStart - reach) / period) * period);
    const end = Math.min(length, toStart + reach);
    for (let at = skip; at < end || at === 0; at += period) {
      const to = Math.min(length, at + dashPx);
      this.canvas.stroke(
        [x0 + ux * at, y0 + uy * at, x0 + ux * to, y0 + uy * to],
        widthPx,
      );
    }
  }

  private toPx(points: ReadonlyArray<{ x: number; y: number }>): number[] {
    const xy = new Array<number>(points.length * 2);
    for (let i = 0; i < points.length; i += 1) {
      xy[2 * i] = this.xPx(points[i]!.x);
      xy[2 * i + 1] = this.yPx(points[i]!.y);
    }
    return xy;
  }

  // --------------------------------------------------------------- text

  textBox(
    text: string,
    x: number,
    y: number,
    sizePx: number,
    vertical = false,
  ): PlotBox {
    const halfW = rasterTextWidth(text, sizePx) / 2 + 2;
    const halfH = sizePx / 2 + 2;
    return vertical
      ? { x0: x - halfH, y0: y - halfW, x1: x + halfH, y1: y + halfW }
      : { x0: x - halfW, y0: y - halfH, x1: x + halfW, y1: y + halfH };
  }

  /**
   * Places for a label inside a ring and the plot, on a few rows, those with
   * the most room first.
   */
  spotsInside(
    ring: ReadonlyArray<{ x: number; y: number }>,
  ): Array<{ x: number; y: number; widthPx: number }> {
    const xy = this.toPx(ring);
    const ys = xy.filter((_, i) => i % 2 === 1);
    const top = Math.max(this.plot.y0, Math.min(...ys));
    const bottom = Math.min(this.plot.y1, Math.max(...ys));
    const spots: Array<{ x: number; y: number; widthPx: number }> = [];
    for (const share of [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9]) {
      const y = top + (bottom - top) * share;
      const cuts: number[] = [];
      for (let i = 0; i < ring.length; i += 1) {
        const j = (i + 1) % ring.length;
        const from = xy[2 * i + 1]! - y;
        const to = xy[2 * j + 1]! - y;
        if (from < 0 === to < 0) continue;
        const x0 = xy[2 * i]!;
        cuts.push(x0 + ((xy[2 * j]! - x0) * from) / (from - to));
      }
      cuts.sort((a, b) => a - b);
      for (let i = 0; i + 1 < cuts.length; i += 2) {
        const left = Math.max(this.plot.x0, cuts[i]!);
        const right = Math.min(this.plot.x1, cuts[i + 1]!);
        if (right <= left) continue;
        const width = right - left;
        spots.push(
          { x: left + width / 2, y, widthPx: width },
          { x: left + width / 4, y, widthPx: width / 2 },
          { x: right - width / 4, y, widthPx: width / 2 },
        );
      }
    }
    return spots.sort((a, b) => b.widthPx - a.widthPx);
  }

  /** The nearest centre at which a box of this size lies inside the plot. */
  insidePlot(box: PlotBox): { x: number; y: number } {
    const { plot } = this;
    const fit = (lo: number, hi: number, min: number, max: number): number => {
      const half = (hi - lo) / 2;
      return Math.max(min + half, Math.min(max - half, (lo + hi) / 2));
    };
    return {
      x: fit(box.x0, box.x1, plot.x0, plot.x1),
      y: fit(box.y0, box.y1, plot.y0, plot.y1),
    };
  }

  /** Write centred text if its box is free; `false` when it was not drawn. */
  tryText(
    text: string,
    x: number,
    y: number,
    options: {
      sizePx: number;
      color: Rgb;
      halo?: Rgb;
      vertical?: boolean;
      avoid: number;
    },
  ): boolean {
    const box = this.textBox(text, x, y, options.sizePx, options.vertical);
    if (!this.labels.isFree(box, options.avoid)) return false;
    drawRasterText(this.canvas, text, x, y, options);
    this.labels.take(box, LabelSpace.TEXT);
    return true;
  }

  // ------------------------------------------------------ grid and frame

  /** Grid coordinates inside `[min, max]`. */
  private gridLines(min: number, max: number): number[] {
    const out: number[] = [];
    for (let i = Math.ceil(min / this.gridMm); i * this.gridMm <= max; i += 1) {
      out.push(i * this.gridMm);
    }
    return out;
  }

  drawGrid(): void {
    const { canvas, plot, area } = this;
    const { grid, gridAlpha } = this.options.theme;
    for (const x of this.gridLines(area.minXMm, area.maxXMm)) {
      const at = Math.round(this.xPx(x));
      canvas.rect(at, plot.y0, at + 1, plot.y1);
    }
    for (const y of this.gridLines(area.minYMm, area.maxYMm)) {
      const at = Math.round(this.yPx(y));
      canvas.rect(plot.x0, at, plot.x1, at + 1);
    }
    canvas.fill(grid, gridAlpha);
  }

  /** The border: title, legend and axis labels in model millimetres. */
  drawFrame(axisLabels: boolean): void {
    const { canvas, plot, area } = this;
    const { title, legend, theme } = this.options;
    canvas.clearClip();
    canvas.rect(plot.x0 - 1, plot.y0 - 1, plot.x1 + 1, plot.y1 + 1);
    canvas.rect(plot.x0, plot.y0, plot.x1, plot.y1);
    canvas.fill(theme.frameLine, 1, "evenodd");

    const firstLine = HEADER_PAD_PX / 2 + HEADER_LINE_PX / 2;
    drawRasterText(canvas, title, HEADER_PAD_PX, firstLine, {
      sizePx: HEADER_TEXT_PX,
      color: theme.text,
      align: "left",
    });
    const rows = this.legendDrawn
      ? legendRows(title, legend, canvas.width)
      : [];
    for (const { label, color, x, row } of rows) {
      const y = firstLine + row * HEADER_LINE_PX;
      canvas.circle(x + 6, y, 6);
      canvas.fill(Number.parseInt(color.slice(1), 16));
      drawRasterText(canvas, label, x + 17, y, {
        sizePx: HEADER_TEXT_PX,
        color: theme.text,
        align: "left",
      });
    }
    if (!axisLabels) return;

    const xs = this.gridLines(area.minXMm, area.maxXMm);
    const ys = this.gridLines(area.minYMm, area.maxYMm);
    for (const x of xs) {
      const at = Math.round(this.xPx(x));
      canvas.rect(at, plot.y1, at + 1, plot.y1 + 5);
    }
    for (const y of ys) {
      const at = Math.round(this.yPx(y));
      canvas.rect(plot.x0 - 5, at, plot.x0, at + 1);
    }
    canvas.fill(theme.text);

    const decimals = Math.max(0, -Math.floor(Math.log10(this.gridMm) + 1e-9));
    const text = { sizePx: AXIS_TEXT_PX, color: theme.text } as const;
    const labelY = plot.y1 + 15;
    drawRasterText(canvas, "mm", plot.x0 - 8, labelY, {
      ...text,
      align: "right",
    });
    for (const x of xs) {
      const at = this.xPx(x);
      const label = decimalText(x, decimals);
      const half = rasterTextWidth(label, AXIS_TEXT_PX) / 2;
      // Clear of the unit in the corner and of the picture's edge.
      if (at - half < plot.x0 - 4 || at + half > canvas.width - 2) continue;
      drawRasterText(canvas, label, at, labelY, text);
    }
    for (const y of ys) {
      const at = this.yPx(y);
      if (at > plot.y1 - 4) continue;
      drawRasterText(canvas, decimalText(y, decimals), plot.x0 - 8, at, {
        ...text,
        align: "right",
      });
    }
  }

  // ------------------------------------------------------------ markers

  /**
   * A ring at each finding and a numbered badge beside it, joined by a line,
   * so the badge does not hide what it points at. Draw them before the text
   * labels, which then keep clear of them. Returns what was left out.
   */
  drawMarkers(markers: readonly ImageMarker[]): string[] {
    const { canvas } = this;
    const { groups, outside } = this.markerGroups(markers);
    for (const { x, y } of groups) {
      this.labels.take(
        { x0: x - 8, y0: y - 8, x1: x + 8, y1: y + 8 },
        LabelSpace.TEXT,
      );
    }
    let crowded = 0;
    const badges: Array<{
      x: number;
      y: number;
      spot: { x: number; y: number };
      label: string;
      halfW: number;
      color: Rgb;
    }> = [];
    for (const { x, y, labels, severity } of groups) {
      const label = joinNumbers(labels);
      const halfW = Math.max(
        BADGE_RADIUS_PX,
        rasterTextWidth(label, BADGE_TEXT_PX) / 2 + 6,
      );
      const spot = this.markerSpot(x, y, halfW, BADGE_RADIUS_PX);
      if (!spot) {
        crowded += labels.length;
        continue;
      }
      this.labels.take(
        {
          x0: spot.x - halfW,
          y0: spot.y - BADGE_RADIUS_PX,
          x1: spot.x + halfW,
          y1: spot.y + BADGE_RADIUS_PX,
        },
        LabelSpace.TEXT,
      );
      badges.push({ x, y, spot, label, halfW, color: MARKER_COLORS[severity] });
    }

    // All badges after all lines, so that no line crosses a number.
    for (const { x, y, spot, color } of badges) {
      const lineEnd = Math.max(0, 1 - 5 / Math.hypot(spot.x - x, spot.y - y));
      const leader = [
        spot.x,
        spot.y,
        spot.x + (x - spot.x) * lineEnd,
        spot.y + (y - spot.y) * lineEnd,
      ];
      const ring = (r: number, w: number): void => {
        canvas.circle(x, y, r + w / 2);
        canvas.circle(x, y, r - w / 2);
      };
      canvas.stroke(leader, 4.5);
      canvas.fill(0x000000, 0.9);
      ring(5, 5);
      canvas.fill(0x000000, 0.9, "evenodd");
      canvas.stroke(leader, 2);
      canvas.fill(color);
      ring(5, 2.2);
      canvas.fill(color, 1, "evenodd");
    }
    for (const { spot, label, halfW, color } of badges) {
      const reach = halfW - BADGE_RADIUS_PX;
      for (const [grow, shade] of [
        [2.5, 0x000000],
        [1.5, 0xffffff],
        [0, color],
      ] as const) {
        canvas.stroke(
          [spot.x - reach, spot.y, spot.x + reach, spot.y],
          2 * (BADGE_RADIUS_PX + grow),
        );
        canvas.fill(shade);
      }
      drawRasterText(canvas, label, spot.x, spot.y, {
        sizePx: BADGE_TEXT_PX,
        color: 0x000000,
      });
    }

    const out: string[] = [];
    if (outside > 0) {
      out.push(`${counted(outside, "marker")} outside the drawn area.`);
    }
    if (crowded > 0) {
      out.push(
        `${counted(crowded, "marker")} without room for a number; draw a smaller area around them.`,
      );
    }
    return out;
  }

  /** Markers inside the plot; those on nearly one spot become one group. */
  private markerGroups(markers: readonly ImageMarker[]): {
    groups: MarkerGroup[];
    outside: number;
  } {
    const groups: MarkerGroup[] = [];
    let outside = 0;
    markers.forEach((marker, index) => {
      if (!areaContains(this.area, marker.xMm, marker.yMm)) {
        outside += 1;
        return;
      }
      const label = marker.label ?? String(index + 1);
      const severity = marker.severity ?? "error";
      const x = this.xPx(marker.xMm);
      const y = this.yPx(marker.yMm);
      const short = label.length <= MAX_SHARED_LABEL;
      const near = groups.find(
        (group) =>
          short &&
          group.shared &&
          Math.hypot(group.x - x, group.y - y) < MARKER_MERGE_PX &&
          joinNumbers([...group.labels, label]).length <= MAX_BADGE_TEXT,
      );
      if (!near) {
        groups.push({ x, y, labels: [label], severity, shared: short });
        return;
      }
      near.labels.push(label);
      if (SEVERITIES.indexOf(severity) < SEVERITIES.indexOf(near.severity)) {
        near.severity = severity;
      }
    });
    return { groups, outside };
  }

  private markerSpot(
    x: number,
    y: number,
    halfW: number,
    halfH: number,
  ): { x: number; y: number } | null {
    for (let distance = 26; distance <= 170; distance += 18) {
      for (let turn = 0; turn < 12; turn += 1) {
        const angle = ((turn * 30 + 45) * Math.PI) / 180;
        const cx = x + Math.cos(angle) * (distance + halfW - halfH);
        const cy = y - Math.sin(angle) * distance;
        const box = {
          x0: cx - halfW - 3,
          y0: cy - halfH - 3,
          x1: cx + halfW + 3,
          y1: cy + halfH + 3,
        };
        if (this.labels.isFree(box, LabelSpace.TEXT)) return { x: cx, y: cy };
      }
    }
    return null;
  }
}
