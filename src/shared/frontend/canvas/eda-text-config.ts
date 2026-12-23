import { preload } from "suspend-react";
import { Text, configureTextBuilder } from "troika-three-text";
// Byte-identical copy of src/core/frontend/public/fonts/eda/manifest.json: Vite
// refuses JS imports from public/, while the font + licence + manifest must still
// ship side by side.
import fontManifest from "./eda-font-manifest.json";

/** Same-origin URL of the bundled font: Vite in development, the local backend in the packaged app. */
export function bundledEdaFontUrl(
  baseUrl: string = import.meta.env.BASE_URL,
): string {
  return `${baseUrl.replace(/\/?$/, "/")}fonts/eda/${fontManifest.filename}`;
}

function isCovered(codePoint: number): boolean {
  return fontManifest.coverage.some(
    ([first, last]) => codePoint >= first! && codePoint <= last!,
  );
}

/**
 * Troika downloads another font from a public CDN for every character its font
 * lacks, so those characters are drawn as the replacement instead. White space
 * after the first character needs no glyph and is kept, line breaks included.
 */
export function drawableEdaText(text: string): string {
  let drawable = "";
  for (const char of text) {
    const isSpace = /\s/u.test(char);
    if (isCovered(char.codePointAt(0)!) || (isSpace && drawable)) {
      drawable += char;
    } else {
      drawable += isSpace ? " " : fontManifest.replacement;
    }
  }
  return drawable;
}

let installed = false;

/**
 * Makes every canvas draw its text with the bundled font and never ask another
 * host for one. Must run before the canvas package is imported: the package
 * requests its default font on import, and Troika ignores later configuration.
 */
export function installBundledEdaText(): void {
  if (installed) return;
  installed = true;
  configureTextBuilder({ defaultFontURL: bundledEdaFontUrl() });

  const sync = Text.prototype.sync;
  Text.prototype.sync = function (callback) {
    this.text = drawableEdaText(this.text);
    sync.call(this, callback);
  };

  // drei suspends the whole scene until the default font has loaded, and for ever
  // when it fails. Marking that wait as done draws the geometry straight away; the
  // text follows when the font arrives.
  void preload(async () => true, ["troika-text", undefined, undefined]);
}
