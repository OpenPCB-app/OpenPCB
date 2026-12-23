import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { peek } from "suspend-react";
import { Text } from "troika-three-text";
import { describe, expect, it, vi } from "vitest";
import {
  bundledEdaFontUrl,
  drawableEdaText,
  installBundledEdaText,
} from "./eda-text-config";

const troika = vi.hoisted(() => ({
  configureTextBuilder: vi.fn(),
  synced: [] as string[],
}));
vi.mock("troika-three-text", () => ({
  configureTextBuilder: troika.configureTextBuilder,
  Text: class {
    text = "";
    sync() {
      troika.synced.push(this.text);
    }
  },
}));

const fontDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../core/frontend/public/fonts/eda");
const publicManifest = JSON.parse(readFileSync(path.join(fontDir, "manifest.json"), "utf8")) as {
  filename: string;
  sha256: string;
};

describe("bundled EDA text", () => {
  it("points at the bundled font on the page's own origin", () => {
    expect(bundledEdaFontUrl("/")).toBe(`/fonts/eda/${publicManifest.filename}`);
    expect(bundledEdaFontUrl("/app")).toBe("/app/fonts/eda/NotoSans-Regular.ttf");
  });

  it("keeps the bundled manifest copy byte-identical to the shipped one", () => {
    expect(readFileSync(new URL("./eda-font-manifest.json", import.meta.url), "utf8"))
      .toBe(readFileSync(path.join(fontDir, "manifest.json"), "utf8"));
  });

  it("pins the exact bytes of the shipped font", () => {
    const bytes = readFileSync(path.join(fontDir, publicManifest.filename));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(publicManifest.sha256);
  });

  it("draws characters the font lacks as '?', so none is fetched from a CDN", () => {
    expect(drawableEdaText("4.7µF Ω ЖИЛА_3V3")).toBe("4.7µF Ω ЖИЛА_3V3");
    expect(drawableEdaText("电源_中 𝛺")).toBe("??_? ?");
    expect(drawableEdaText("\n电\n源")).toBe(" ?\n?");
  });

  it("configures the text engine once however many canvas modules install it", () => {
    installBundledEdaText();
    installBundledEdaText();
    expect(troika.configureTextBuilder).toHaveBeenCalledTimes(1);
    expect(troika.configureTextBuilder).toHaveBeenCalledWith({
      defaultFontURL: bundledEdaFontUrl(),
    });

    const label = new Text();
    label.text = "VCC_中";
    label.sync();
    expect(troika.synced).toEqual(["VCC_?"]);
  });

  it("does not make the scene wait for the font, which may never arrive", async () => {
    installBundledEdaText();
    await Promise.resolve();
    // The key drei's Text suspends on when no font is named.
    expect(peek(["troika-text", undefined, undefined])).toBe(true);
  });
});
