/**
 * H13 OP9 grep guard (H13 §3.1.4, KF1 §4): KiCad board/schematic Y is converted at
 * ONE site. No designer KiCad-project import file may dereference a K-frame Y
 * (`.yMm`, or a bbox `.minYMm` / `.maxYMm`) outside `kicad-frame.ts`,
 * `frame-port.ts` or an allow-listed parser file.
 *
 * `PRE_H14_CALL_SITES` was the ratchet for importer files that still copied KiCad
 * coordinates verbatim. All of them now go through the frame; the list stays empty.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const IMPORT_DIR = path.resolve(
  import.meta.dir,
  "../../../modules/designer/backend/import/kicad-project",
);
const FRAME_FILES = new Set(["kicad-frame.ts", "frame-port.ts"]);
/** Files that read KiCad source units on purpose (H14 census). None yet. */
const PARSER_FILES = new Set<string>([]);
const PRE_H14_CALL_SITES = new Map<string, string>([]);
const K_FRAME_Y = /\.(?:y|minY|maxY)Mm\b/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

/** Comments may cite `.yMm`; code may not. */
function code(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("KiCad frame boundary (exactly-once rule)", () => {
  const files = sourceFiles(IMPORT_DIR);
  const rel = (f: string) => path.relative(IMPORT_DIR, f);

  test("the frame helper exists and is the scanned tree's conversion site", () => {
    expect(files.map(rel)).toContain("kicad-frame.ts");
    expect(K_FRAME_Y.test(code(path.join(IMPORT_DIR, "kicad-frame.ts")))).toBe(true);
  });

  test("no other import file dereferences a KiCad Y", () => {
    const offenders = files
      .map(rel)
      .filter((f) => !FRAME_FILES.has(f) && !PARSER_FILES.has(f) && !PRE_H14_CALL_SITES.has(f))
      .filter((f) => K_FRAME_Y.test(code(path.join(IMPORT_DIR, f))));
    expect(offenders).toEqual([]);
  });

  test("no importer file is exempt any more", () => {
    expect([...PRE_H14_CALL_SITES.keys()]).toEqual([]);
  });
});
