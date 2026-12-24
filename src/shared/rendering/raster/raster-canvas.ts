/**
 * Anti-aliased software rasteriser for pictures made in the backend, where no
 * browser canvas exists. Pure typed arrays, no dependency.
 *
 * Shapes are appended to ONE current path and painted by `fill`. Every edge
 * adds its exact signed pixel area to an accumulation buffer, so a painted
 * path has exact coverage on its edges and each pixel is blended once per
 * `fill`, however many of its shapes overlap there. Shapes that wind in opposite
 * directions cancel where they overlap; `unite` them one by one instead.
 *
 * All coordinates are pixels, Y down, pixel (0, 0) covering [0, 1) x [0, 1).
 */

export type FillRule = "nonzero" | "evenodd";

/** 0xRRGGBB. */
export type Rgb = number;

/** Beyond this a coordinate is corrupt data, and its path is not painted. */
export const MAX_COORD_PX = 1e9;
/** Largest distance between a true arc and its chord. */
const ARC_TOLERANCE_PX = 0.05;
/** Coverage below this cannot change an 8-bit channel. */
const MIN_COVERAGE = 1 / 512;

export class RasterCanvas {
  readonly width: number;
  readonly height: number;
  /** RGB, 3 bytes a pixel, rows top to bottom. */
  readonly pixels: Uint8Array;

  /** Two spare cells per row: an edge ON the right border writes past it. */
  private readonly stride: number;
  private readonly area: Float32Array;
  private readonly rowMin: Int32Array;
  private readonly rowMax: Int32Array;
  private touchedMinY: number;
  private touchedMaxY = -1;
  /** Coverage of the shapes united so far, 255 = full; allocated on first use. */
  private union: Uint8Array | null = null;
  private unionMinY: number;
  private unionMaxY = -1;

  private clipX0 = 0;
  private clipY0 = 0;
  private clipX1: number;
  private clipY1: number;

  private startX = 0;
  private startY = 0;
  private penX = 0;
  private penY = 0;
  private open = false;
  private corrupt = false;

  constructor(width: number, height: number, background: Rgb) {
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1
    ) {
      throw new RangeError(`Invalid canvas size ${width} x ${height}`);
    }
    this.width = width;
    this.height = height;
    this.pixels = new Uint8Array(width * height * 3);
    this.stride = width + 2;
    this.area = new Float32Array(this.stride * height);
    this.rowMin = new Int32Array(height).fill(width);
    this.rowMax = new Int32Array(height).fill(-1);
    this.touchedMinY = height;
    this.unionMinY = height;
    this.clipX1 = width;
    this.clipY1 = height;
    this.fillRect(0, 0, width, height, background);
  }

  /** Limit painting to whole pixels [x0, x1) x [y0, y1). */
  setClip(x0: number, y0: number, x1: number, y1: number): void {
    this.clipX0 = Math.max(0, Math.round(x0));
    this.clipY0 = Math.max(0, Math.round(y0));
    this.clipX1 = Math.min(this.width, Math.round(x1));
    this.clipY1 = Math.min(this.height, Math.round(y1));
  }

  clearClip(): void {
    this.setClip(0, 0, this.width, this.height);
  }

  // ---------------------------------------------------------------- path

  moveTo(x: number, y: number): void {
    this.closePath();
    this.startX = x;
    this.startY = y;
    this.penX = x;
    this.penY = y;
    this.open = true;
  }

  lineTo(x: number, y: number): void {
    this.edge(this.penX, this.penY, x, y);
    this.penX = x;
    this.penY = y;
  }

  closePath(): void {
    if (!this.open) return;
    this.edge(this.penX, this.penY, this.startX, this.startY);
    this.open = false;
  }

  circle(cx: number, cy: number, radius: number): void {
    this.moveTo(cx + radius, cy);
    this.arc(cx, cy, radius, 0, -2 * Math.PI);
    this.closePath();
  }

  rect(x0: number, y0: number, x1: number, y1: number): void {
    this.moveTo(x0, y0);
    this.lineTo(x1, y0);
    this.lineTo(x1, y1);
    this.lineTo(x0, y1);
    this.closePath();
  }

  /**
   * Append the outline of a stroke with round caps and joins. `xy` holds
   * x0, y0, x1, y1, ...; a line that ends where it starts gets a join there.
   */
  stroke(xy: ArrayLike<number>, widthPx: number): void {
    const r = widthPx / 2;
    const n = xy.length >> 1;
    if (n === 0 || !(r > 0)) return;
    const closed = n > 2 && xy[0] === xy[2 * n - 2] && xy[1] === xy[2 * n - 1];

    let firstNx = 0;
    let firstNy = 0;
    let prevNx = 0;
    let prevNy = 0;
    let started = false;
    let px = xy[0]!;
    let py = xy[1]!;
    for (let i = 1; i < n; i += 1) {
      const qx = xy[2 * i]!;
      const qy = xy[2 * i + 1]!;
      const len = Math.hypot(qx - px, qy - py);
      if (len === 0) continue;
      const nx = (-(qy - py) / len) * r;
      const ny = ((qx - px) / len) * r;
      if (started) {
        this.join(px, py, prevNx, prevNy, nx, ny, r);
      } else {
        started = true;
        firstNx = nx;
        firstNy = ny;
        if (!closed) this.halfDisc(px, py, -nx, -ny, r);
      }
      this.moveTo(px + nx, py + ny);
      this.lineTo(qx + nx, qy + ny);
      this.lineTo(qx - nx, qy - ny);
      this.lineTo(px - nx, py - ny);
      this.closePath();
      prevNx = nx;
      prevNy = ny;
      px = qx;
      py = qy;
    }
    if (!started) this.circle(px, py, r);
    else if (closed) this.join(px, py, prevNx, prevNy, firstNx, firstNy, r);
    else this.halfDisc(px, py, prevNx, prevNy, r);
  }

  /** Paint the current path and start a new one. */
  fill(color: Rgb, alpha = 1, rule: FillRule = "nonzero"): void {
    this.finishPath(rule, Math.min(1, Math.max(0, alpha)), color, null);
  }

  /**
   * Add the area of the current path to the union that `fillUnion` paints, and
   * start a new path.
   */
  unite(rule: FillRule = "nonzero"): void {
    this.closePath();
    this.union ??= new Uint8Array(this.width * this.height);
    this.unionMinY = Math.min(this.unionMinY, this.touchedMinY);
    this.unionMaxY = Math.max(this.unionMaxY, this.touchedMaxY);
    this.finishPath(rule, 1, 0, this.union);
  }

  /** Paint what `unite` collected, every pixel once, and forget it. */
  fillUnion(color: Rgb, alpha = 1): void {
    const { union, width } = this;
    const opacity = Math.min(1, Math.max(0, alpha)) / 255;
    if (union && this.unionMaxY >= this.unionMinY) {
      const end = (this.unionMaxY + 1) * width;
      for (let i = this.unionMinY * width; i < end; i += 1) {
        const coverage = union[i]!;
        if (coverage > 0) this.blend(i * 3, color, coverage * opacity);
      }
      union.fill(0, this.unionMinY * width, end);
    }
    this.unionMinY = this.height;
    this.unionMaxY = -1;
  }

  /** Paint whole pixels [x0, x1) x [y0, y1) without touching the path. */
  fillRect(x0: number, y0: number, x1: number, y1: number, color: Rgb): void {
    const { pixels, width } = this;
    const left = Math.max(this.clipX0, x0);
    const right = Math.min(this.clipX1, x1);
    for (
      let y = Math.max(this.clipY0, y0);
      y < Math.min(this.clipY1, y1);
      y += 1
    ) {
      let p = (y * width + left) * 3;
      for (let x = left; x < right; x += 1) {
        pixels[p] = color >> 16;
        pixels[p + 1] = color >> 8;
        pixels[p + 2] = color;
        p += 3;
      }
    }
  }

  // ------------------------------------------------------------ internals

  /** Turn the accumulated path into coverage, for the pixels or the union. */
  private finishPath(
    rule: FillRule,
    opacity: number,
    color: Rgb,
    union: Uint8Array | null,
  ): void {
    this.closePath();
    const paint = !this.corrupt && opacity > 0;
    this.corrupt = false;
    const { area, stride, width, clipX1 } = this;
    const evenOdd = rule === "evenodd";
    for (let y = this.touchedMinY; y <= this.touchedMaxY; y += 1) {
      const from = this.rowMin[y]!;
      const to = this.rowMax[y]!;
      this.rowMin[y] = width;
      this.rowMax[y] = -1;
      if (to < from) continue;
      const row = y * stride;
      if (paint) {
        const last = Math.min(to, clipX1 - 1);
        let sum = 0;
        for (let x = from; x <= last; x += 1) {
          sum += area[row + x]!;
          let coverage = sum < 0 ? -sum : sum;
          if (coverage < MIN_COVERAGE) continue;
          if (evenOdd) {
            coverage %= 2;
            if (coverage > 1) coverage = 2 - coverage;
          } else if (coverage > 1) {
            coverage = 1;
          }
          const i = y * width + x;
          if (union) {
            const level = Math.round(coverage * 255);
            if (level > union[i]!) union[i] = level;
          } else {
            this.blend(i * 3, color, coverage * opacity);
          }
        }
      }
      area.fill(0, row + from, row + to + 1);
    }
    this.touchedMinY = this.height;
    this.touchedMaxY = -1;
  }

  /** Mix `color` into the pixel whose red byte is at `p`. */
  private blend(p: number, color: Rgb, a: number): void {
    const { pixels } = this;
    const cr = (color >> 16) & 255;
    const cg = (color >> 8) & 255;
    const cb = color & 255;
    if (a > 0.998) {
      pixels[p] = cr;
      pixels[p + 1] = cg;
      pixels[p + 2] = cb;
      return;
    }
    const dr = pixels[p]!;
    const dg = pixels[p + 1]!;
    const db = pixels[p + 2]!;
    pixels[p] = dr + (cr - dr) * a + 0.5;
    pixels[p + 1] = dg + (cg - dg) * a + 0.5;
    pixels[p + 2] = db + (cb - db) * a + 0.5;
  }

  /** Chords from the pen along a circle; the caller has moved to its start. */
  private arc(
    cx: number,
    cy: number,
    radius: number,
    startAngle: number,
    sweep: number,
  ): void {
    const step = 2 * Math.acos(Math.max(0.5, 1 - ARC_TOLERANCE_PX / radius));
    // A radius that is not a number would otherwise never end the loop.
    const steps = Number.isFinite(step)
      ? Math.max(1, Math.ceil(Math.abs(sweep) / step))
      : 1;
    for (let i = 1; i <= steps; i += 1) {
      const a = startAngle + (sweep * i) / steps;
      this.lineTo(cx + radius * Math.cos(a), cy + radius * Math.sin(a));
    }
  }

  private halfDisc(
    cx: number,
    cy: number,
    nx: number,
    ny: number,
    r: number,
  ): void {
    this.moveTo(cx + nx, cy + ny);
    this.arc(cx, cy, r, Math.atan2(ny, nx), -Math.PI);
    this.closePath();
  }

  /**
   * The pie slice on the outer side of a bend. Every piece of a stroke winds
   * the same way, so shared edges cancel and joints leave no seam.
   */
  private join(
    x: number,
    y: number,
    n1x: number,
    n1y: number,
    n2x: number,
    n2y: number,
    r: number,
  ): void {
    const cross = n1x * n2y - n1y * n2x;
    const turn = Math.atan2(cross, n1x * n2x + n1y * n2y);
    if (turn === 0) return;
    this.moveTo(x, y);
    if (turn < 0) {
      this.lineTo(x + n1x, y + n1y);
      this.arc(x, y, r, Math.atan2(n1y, n1x), turn);
    } else {
      this.lineTo(x - n2x, y - n2y);
      this.arc(x, y, r, Math.atan2(-n2y, -n2x), -turn);
    }
    this.closePath();
  }

  /** Clip an edge to the clip box, then accumulate it. */
  private edge(x0: number, y0: number, x1: number, y1: number): void {
    // Written so that NaN fails the test as well.
    if (
      !(
        Math.abs(x0) < MAX_COORD_PX &&
        Math.abs(y0) < MAX_COORD_PX &&
        Math.abs(x1) < MAX_COORD_PX &&
        Math.abs(y1) < MAX_COORD_PX
      )
    ) {
      this.corrupt = true;
      return;
    }
    if (y0 === y1) return;
    const top = this.clipY0;
    const bottom = this.clipY1;
    if ((y0 <= top && y1 <= top) || (y0 >= bottom && y1 >= bottom)) return;
    const slope = (x1 - x0) / (y1 - y0);
    if (y0 < top) {
      x0 += (top - y0) * slope;
      y0 = top;
    } else if (y0 > bottom) {
      x0 += (bottom - y0) * slope;
      y0 = bottom;
    }
    if (y1 < top) {
      x1 += (top - y1) * slope;
      y1 = top;
    } else if (y1 > bottom) {
      x1 += (bottom - y1) * slope;
      y1 = bottom;
    }
    this.edgeAcrossX(x0, y0, x1, y1, this.clipX0, this.clipX1);
  }

  /**
   * What lies left of the clip box still decides the winding inside it, so it
   * is moved onto the border instead of dropped; the right side likewise, to
   * extend the row's span to the border.
   */
  private edgeAcrossX(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    left: number,
    right: number,
  ): void {
    if (x0 <= left && x1 <= left) {
      this.accumulate(left, y0, left, y1);
      return;
    }
    if (x0 >= right && x1 >= right) {
      this.accumulate(right, y0, right, y1);
      return;
    }
    for (const border of [left, right]) {
      if ((x0 < border && x1 > border) || (x0 > border && x1 < border)) {
        const y = y0 + ((border - x0) * (y1 - y0)) / (x1 - x0);
        this.edgeAcrossX(x0, y0, border, y, left, right);
        this.edgeAcrossX(border, y, x1, y1, left, right);
        return;
      }
    }
    this.accumulate(x0, y0, x1, y1);
  }

  /**
   * Add one clipped edge to the buffer: cell x receives the change in covered
   * area between pixel x - 1 and pixel x of that row, so a running sum over
   * the row gives the signed coverage.
   */
  private accumulate(x0: number, y0: number, x1: number, y1: number): void {
    if (y0 === y1) return;
    const { area, stride, rowMin, rowMax } = this;
    let sign = 1;
    if (y0 > y1) {
      sign = -1;
      let swap = x0;
      x0 = x1;
      x1 = swap;
      swap = y0;
      y0 = y1;
      y1 = swap;
    }
    const slope = (x1 - x0) / (y1 - y0);
    const lo = Math.min(x0, x1);
    const hi = Math.max(x0, x1);
    const firstRow = Math.floor(y0);
    const lastRow = Math.min(this.height, Math.ceil(y1)) - 1;
    if (firstRow < this.touchedMinY) this.touchedMinY = firstRow;
    if (lastRow > this.touchedMaxY) this.touchedMaxY = lastRow;
    let x = x0;
    for (let y = firstRow; y <= lastRow; y += 1) {
      const dy = Math.min(y + 1, y1) - Math.max(y, y0);
      // Rounding along a long edge must not leave the clipped range.
      const next = Math.min(hi, Math.max(lo, x + slope * dy));
      const d = dy * sign;
      const xa = x < next ? x : next;
      const xb = x < next ? next : x;
      x = next;
      const ia = Math.floor(xa);
      const ib = Math.ceil(xb);
      if (ia < rowMin[y]!) rowMin[y] = ia;
      const reach = ib > ia ? ib : ia + 1;
      if (reach > rowMax[y]!) rowMax[y] = reach;
      const cell = y * stride + ia;
      if (ib <= ia + 1) {
        const mid = d * ((xa + xb) / 2 - ia);
        area[cell] = area[cell]! + d - mid;
        area[cell + 1] = area[cell + 1]! + mid;
        continue;
      }
      // The edge crosses several pixels in this row: a triangle in the first
      // and last, trapezoids of equal growth between them.
      const perPx = 1 / (xb - xa);
      const inFirst = 1 - (xa - ia);
      const inLast = xb - (ib - 1);
      const firstArea = 0.5 * perPx * inFirst * inFirst;
      const lastArea = 0.5 * perPx * inLast * inLast;
      const count = ib - ia;
      area[cell] = area[cell]! + d * firstArea;
      if (count === 2) {
        area[cell + 1] = area[cell + 1]! + d * (1 - firstArea - lastArea);
      } else {
        const second = perPx * (inFirst + 0.5);
        area[cell + 1] = area[cell + 1]! + d * (second - firstArea);
        for (let i = 2; i < count - 1; i += 1) {
          area[cell + i] = area[cell + i]! + d * perPx;
        }
        const beforeLast = second + (count - 3) * perPx;
        area[cell + count - 1] =
          area[cell + count - 1]! + d * (1 - beforeLast - lastArea);
      }
      area[cell + count] = area[cell + count]! + d * lastArea;
    }
  }
}
