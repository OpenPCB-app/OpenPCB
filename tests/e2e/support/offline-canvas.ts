import { expect, type Locator, type Page } from "@playwright/test";

const TROIKA_FONT_RESOLVER = "https://cdn.jsdelivr.net/gh/lojjic/unicode-font-resolver@";

export function isRemoteFontRequest(url: string): boolean {
  return url.startsWith(TROIKA_FONT_RESOLVER) || /\.(?:woff2?|[ot]tf)$/i.test(new URL(url).pathname);
}

/** Sample both rectangles in one frame. Separate browser round trips can
 * straddle R3F's resize and the first (expensive) shader compilation. */
export function canvasFillsArea(area: Locator): Promise<boolean> {
  return area.evaluate((host) => {
    const actual = host.querySelector("canvas")?.getBoundingClientRect();
    const expected = host.getBoundingClientRect();
    return !!actual && actual.width > 0 && actual.height > 0 &&
      Math.abs(actual.width - expected.width) < 2 &&
      Math.abs(actual.height - expected.height) < 2;
  });
}

interface CanvasPaint { pixels: number; painted: number }

/**
 * Pixels that differ from the dominant (background) colour. A suspended R3F
 * scene paints only its clear colour, so `painted` is 0 for it.
 */
export async function canvasPaint(page: Page, canvas: Locator): Promise<CanvasPaint> {
  const png = await canvas.screenshot();
  return page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const surface = document.createElement("canvas");
    surface.width = bitmap.width;
    surface.height = bitmap.height;
    const context = surface.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    const counts = new Map<number, number>();
    for (let i = 0; i < data.length; i += 4) {
      const key = ((data[i]! >> 3) << 10) | ((data[i + 1]! >> 3) << 5) | (data[i + 2]! >> 3);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const background = Math.max(...counts.values());
    const pixels = data.length / 4;
    return { pixels, painted: pixels - background };
  }, png.toString("base64"));
}

export async function expectCanvasGeometry(page: Page, canvas: Locator, what: string): Promise<void> {
  await expect.poll(async () => {
    const paint = await canvasPaint(page, canvas);
    return paint.painted / paint.pixels;
  }, { message: `${what} must paint geometry, not only its clear colour`, timeout: 20_000 }).toBeGreaterThan(0.001);
}
