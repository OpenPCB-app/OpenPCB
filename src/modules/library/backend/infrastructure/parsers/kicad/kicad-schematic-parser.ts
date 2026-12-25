/**
 * KiCad Schematic File Parser (.kicad_sch)
 *
 * Reference: https://dev-docs.kicad.org/en/file-formats/sexpr-schematic/index.html
 *
 * Extracts the minimum set of entities OpenPCB's designer module consumes:
 *   - symbol instances (lib_id, lib_name, refdes, value, at, rotation,
 *     mirror, unit, uuid, in_bom / on_board / dnp, per-project instances)
 *   - wires (point chain)
 *   - junctions
 *   - labels + global labels
 *   - power symbols (refdes prefix `#` / lib_id `power:*`)
 *   - hierarchical sheet references (uuid, Sheetfile, pins, instances)
 *   - no_connect markers, netclass_flag directive labels
 *   - root sheet_instances / KiCad 6 symbol_instances
 *   - buses, bus entries and bus aliases
 *
 * Unsupported / ignored: texts, drawings and images (counted only),
 * symbol body re-definitions (lib_symbols is preserved raw for the
 * library-ingestion step but not parsed here).
 *
 * All coordinates are kept in KiCad's native mm units. Rotation is degrees
 * (0/90/180/270). Sub-tokens that fail to validate emit warnings rather
 * than throw — partial schematics still load.
 */

import {
  parseNetclassFlag,
  readInstancePaths,
  readProjectInstances,
  readYesNo,
} from "./kicad-schematic-instances";
import {
  type SExpr,
  findNode,
  findNodes,
  getNumberValue,
  getStringValue,
  parseSexpr,
} from "@openpcb/kicad-parsers";

export interface ParsedKicadSchematic {
  version: number | null;
  generator: string | null;
  /** The file's own `(uuid …)` — the root's names the instance-path root. */
  uuid: string | null;
  symbols: ParsedKicadSchSymbol[];
  wires: ParsedKicadSchWire[];
  junctions: ParsedKicadSchJunction[];
  labels: ParsedKicadSchLabel[];
  globalLabels: ParsedKicadSchLabel[];
  /**
   * `(hierarchical_label "NAME" (shape ...) (at X Y rot) ...)` — these stitch
   * sub-sheet nets to the parent sheet's `(sheet (pin "NAME" ...))` entries
   * by string equality on NAME (per KiCad spec).
   */
  hierarchicalLabels: ParsedKicadSchLabel[];
  powerSymbols: ParsedKicadSchPowerSymbol[];
  hierarchicalSheets: ParsedKicadSchSheet[];
  noConnects: ParsedKicadSchPoint[];
  /** `(netclass_flag …)` directive labels (H14 §3.9). */
  netclassFlags: ParsedKicadSchNetclassFlag[];
  /** `(bus (pts …))`: drawn like a wire, on its own layer. */
  buses: ParsedKicadSchPoint[][];
  /** `(bus_entry …)`: both ends of the diagonal between a wire and a bus. */
  busEntries: Array<[ParsedKicadSchPoint, ParsedKicadSchPoint]>;
  /** `(bus_alias "NAME" (members …))`: `{NAME}` in a bus label. */
  busAliases: Array<{ name: string; members: string[] }>;
  /** Texts, drawings and images, which have no counterpart here. */
  drawingCount: number;
  /** Root `(sheet_instances (path "/…" (page "N")) …)`. */
  sheetInstances: Array<{ path: string; page: string | null }>;
  /** KiCad 6 root `(symbol_instances (path "/…" (reference …) (unit …)) …)`. */
  symbolInstances: ParsedKicadSchSymbolInstance[];
  /** Raw `(lib_symbols ...)` block, for library-ingestion phase. */
  libSymbolsRaw: SExpr | null;
  warnings: ParsedKicadProjectWarning[];
}

export interface ParsedKicadSchSymbol {
  uuid: string | null;
  libId: string;
  /** KiCad 7+ `(lib_name …)`: the embedded `lib_symbols` variant this uses. */
  libName: string | null;
  /** `(mirror x|y)`; `null` when not mirrored. */
  mirror: "x" | "y" | null;
  /** KiCad defaults when absent: in BOM, on board, not DNP. */
  inBom: boolean;
  onBoard: boolean;
  dnp: boolean;
  /** KiCad 7+ per-project `(instances (project … (path … (reference) (unit))))`. */
  instances: ParsedKicadSchSymbolInstance[];
  reference: string;
  value: string | null;
  unit: number;
  /** `(convert N)`: the body style, 2 for the De Morgan one; 1 when absent. */
  bodyStyle: number;
  /** The alternate function chosen for a pin, by pin number. */
  pinAlternates: Record<string, string>;
  at: ParsedKicadSchPoint;
  rotationDeg: number;
  /**
   * True for a `#` reference, KiCad's mark for a symbol that is no part (power
   * symbols, flags, logos), and for a power symbol of any library.
   */
  isPower: boolean;
  /** Raw properties (Reference, Value, Footprint, Datasheet, custom). */
  properties: Record<string, string>;
}

export interface ParsedKicadSchPowerSymbol {
  uuid: string | null;
  /** Source identity: a PWR_FLAG is a local assertion, regardless of Value. */
  libId: string;
  reference: string;
  /** Value property (GND, +3V3, …); not a net name for power:PWR_FLAG. */
  netName: string;
  at: ParsedKicadSchPoint;
  rotationDeg: number;
  /** The full symbol record (lib id, mirror, flags, instances). */
  symbol: ParsedKicadSchSymbol;
}

export interface ParsedKicadSchSymbolInstance {
  /** Project name; `null` for KiCad 6 root `symbol_instances` rows. */
  project: string | null;
  path: string;
  reference: string | null;
  unit: number | null;
  /** Only in files older than KiCad 7.0; blank where the field counts. */
  value: string | null;
  footprint: string | null;
}

export interface ParsedKicadSchNetclassFlag {
  uuid: string | null;
  /** The connection point. */
  at: ParsedKicadSchPoint;
  rotationDeg: number;
  /** The `Netclass` property value; `null` when absent or empty. */
  netclass: string | null;
  properties: Record<string, string>;
}

export interface ParsedKicadSchWire {
  uuid: string | null;
  points: ParsedKicadSchPoint[];
  /** True when at least one segment is not strictly horizontal or vertical. */
  hasDiagonal: boolean;
}

export interface ParsedKicadSchJunction {
  uuid: string | null;
  at: ParsedKicadSchPoint;
}

export interface ParsedKicadSchLabel {
  uuid: string | null;
  text: string;
  at: ParsedKicadSchPoint;
  rotationDeg: number;
  /** input|output|bidirectional|tri_state|passive (global labels only). */
  shape: string | null;
}

export interface ParsedKicadSchSheet {
  uuid: string | null;
  sheetName: string;
  sheetFile: string;
  /** `sheetFile` with `\\` separators as `/` (resolution is the planner's). */
  sheetFilePath: string;
  /** KiCad 7+ `(instances (project … (path … (page …))))`. */
  instances: Array<{
    project: string | null;
    path: string;
    page: string | null;
  }>;
  at: ParsedKicadSchPoint;
  size: { widthMm: number; heightMm: number };
  pins: ParsedKicadSchSheetPin[];
}

export interface ParsedKicadSchSheetPin {
  name: string;
  electricalType: string;
  at: ParsedKicadSchPoint;
  rotationDeg: number;
}

export interface ParsedKicadSchPoint {
  xMm: number;
  yMm: number;
}

export interface ParsedKicadProjectWarning {
  code: string;
  message: string;
  severity?: "info" | "warning";
}

const DRAWING_TOKENS = [
  "text",
  "text_box",
  "polyline",
  "bezier",
  "arc",
  "circle",
  "rectangle",
  "image",
];

export function parseKicadSchematic(source: string): ParsedKicadSchematic {
  const warnings: ParsedKicadProjectWarning[] = [];
  let expr: SExpr;
  try {
    expr = parseSexpr(source);
  } catch (error) {
    throw new Error(
      `Failed to parse .kicad_sch: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(expr) || expr[0] !== "kicad_sch") {
    throw new Error("Not a .kicad_sch file (missing kicad_sch root token)");
  }

  const version = getNumberValue(findNode(expr, "version") ?? [], 1);
  const generator = getStringValue(findNode(expr, "generator") ?? [], 1);
  const libSymbolsRaw = findNode(expr, "lib_symbols");

  const symbols: ParsedKicadSchSymbol[] = [];
  const powerSymbols: ParsedKicadSchPowerSymbol[] = [];
  const powerLibNames = new Set(
    findNodes(libSymbolsRaw ?? [], "symbol")
      .filter((node) => findNode(node, "power"))
      .map((node) => getStringValue(node, 1)),
  );
  for (const node of findNodes(expr, "symbol")) {
    const parsed = parseSymbolInstance(node, powerLibNames, warnings);
    if (!parsed) continue;
    if (parsed.isPower) {
      powerSymbols.push({
        uuid: parsed.uuid,
        libId: parsed.libId,
        reference: parsed.reference,
        netName: parsed.value ?? parsed.reference.replace(/^#PWR0*/, ""),
        at: parsed.at,
        rotationDeg: parsed.rotationDeg,
        symbol: parsed,
      });
    } else {
      symbols.push(parsed);
    }
  }

  const wires = findNodes(expr, "wire")
    .map((node) => parseWire(node, warnings))
    .filter((w): w is ParsedKicadSchWire => w !== null);

  const junctions = findNodes(expr, "junction")
    .map((node) => parseJunction(node))
    .filter((j): j is ParsedKicadSchJunction => j !== null);

  const labels = findNodes(expr, "label")
    .map((node) => parseLabel(node, null))
    .filter((l): l is ParsedKicadSchLabel => l !== null);

  const globalLabels = findNodes(expr, "global_label")
    .map((node) => parseLabel(node, "global"))
    .filter((l): l is ParsedKicadSchLabel => l !== null);

  const hierarchicalLabels = findNodes(expr, "hierarchical_label")
    .map((node) => parseLabel(node, "global"))
    .filter((l): l is ParsedKicadSchLabel => l !== null);

  const noConnects = findNodes(expr, "no_connect")
    .map((node) => readAtPoint(findNode(node, "at")))
    .filter((p): p is ParsedKicadSchPoint => p !== null);

  const hierarchicalSheets = findNodes(expr, "sheet")
    .map((node) => parseSheet(node, warnings))
    .filter((s): s is ParsedKicadSchSheet => s !== null);

  return {
    version,
    generator,
    uuid: getStringValue(findNode(expr, "uuid") ?? [], 1),
    symbols,
    wires,
    junctions,
    labels,
    globalLabels,
    hierarchicalLabels,
    powerSymbols,
    hierarchicalSheets,
    noConnects,
    netclassFlags: findNodes(expr, "netclass_flag")
      .map((node) => parseNetclassFlag(node))
      .filter((f): f is ParsedKicadSchNetclassFlag => f !== null),
    buses: findNodes(expr, "bus").map(readPoints),
    busEntries: findNodes(expr, "bus_entry").flatMap((node) => {
      const at = readAtPoint(findNode(node, "at"));
      const size = readAtPoint(findNode(node, "size"));
      if (!at || !size) return [];
      return [[at, { xMm: at.xMm + size.xMm, yMm: at.yMm + size.yMm }]];
    }),
    busAliases: findNodes(expr, "bus_alias").map((node) => ({
      name: getStringValue(node, 1) ?? "",
      members: (findNode(node, "members") ?? []).slice(1).map(String),
    })),
    drawingCount: DRAWING_TOKENS.reduce(
      (count, token) => count + findNodes(expr, token).length,
      0,
    ),
    sheetInstances: findNodes(findNode(expr, "sheet_instances") ?? [], "path")
      .map((node) => ({
        path: getStringValue(node, 1) ?? "",
        page: getStringValue(findNode(node, "page") ?? [], 1),
      }))
      .filter((row) => row.path !== ""),
    symbolInstances: readInstancePaths(
      findNode(expr, "symbol_instances") ?? [],
      null,
    ).map(({ page: _page, ...row }) => row),
    libSymbolsRaw: libSymbolsRaw ?? null,
    warnings,
  };
}

function parseSymbolInstance(
  node: SExpr[],
  powerLibNames: ReadonlySet<string | null>,
  warnings: ParsedKicadProjectWarning[],
): ParsedKicadSchSymbol | null {
  const libIdNode = findNode(node, "lib_id");
  const libId = libIdNode ? getStringValue(libIdNode, 1) : null;
  if (!libId) {
    warnings.push({
      code: "symbol_missing_lib_id",
      message: "Symbol instance missing lib_id; skipped.",
    });
    return null;
  }
  const at = readAtPoint(findNode(node, "at"));
  if (!at) {
    warnings.push({
      code: "symbol_missing_at",
      message: `Symbol '${libId}' missing (at ...); skipped.`,
    });
    return null;
  }
  const rotationDeg = readAtRotation(findNode(node, "at"));
  const uuid = getStringValue(findNode(node, "uuid") ?? [], 1);
  const unit = getNumberValue(findNode(node, "unit") ?? [], 1) ?? 1;
  const pinAlternates: Record<string, string> = {};
  for (const pin of findNodes(node, "pin")) {
    const alternate = getStringValue(findNode(pin, "alternate") ?? [], 1);
    if (alternate) pinAlternates[getStringValue(pin, 1) ?? ""] = alternate;
  }

  const properties: Record<string, string> = {};
  for (const prop of findNodes(node, "property")) {
    const key = getStringValue(prop, 1);
    const value = getStringValue(prop, 2);
    if (key !== null && value !== null) properties[key] = value;
  }
  const reference = properties["Reference"] ?? "?";
  const value = properties["Value"] ?? null;
  const libName = getStringValue(findNode(node, "lib_name") ?? [], 1);
  const isPower =
    reference.startsWith("#") ||
    libId.startsWith("power:") ||
    powerLibNames.has(libName ?? libId);
  const mirror = getStringValue(findNode(node, "mirror") ?? [], 1);

  return {
    uuid,
    libId,
    libName,
    mirror: mirror === "x" || mirror === "y" ? mirror : null,
    inBom: readYesNo(node, "in_bom") ?? true,
    onBoard: readYesNo(node, "on_board") ?? true,
    dnp: readYesNo(node, "dnp") ?? false,
    instances: readProjectInstances(node).map(({ page: _page, ...row }) => row),
    reference,
    value,
    unit,
    bodyStyle: getNumberValue(findNode(node, "convert") ?? [], 1) ?? 1,
    pinAlternates,
    at,
    rotationDeg,
    isPower,
    properties,
  };
}

function parseWire(
  node: SExpr[],
  warnings: ParsedKicadProjectWarning[],
): ParsedKicadSchWire | null {
  const points = readPoints(node);
  if (points.length < 2) return null;
  let hasDiagonal = false;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    if (a.xMm !== b.xMm && a.yMm !== b.yMm) {
      hasDiagonal = true;
      break;
    }
  }
  if (hasDiagonal) {
    warnings.push({
      code: "wire_diagonal",
      message: "Diagonal wire segment found; it is kept as drawn.",
    });
  }
  return {
    uuid: getStringValue(findNode(node, "uuid") ?? [], 1),
    points,
    hasDiagonal,
  };
}

function readPoints(node: SExpr[]): ParsedKicadSchPoint[] {
  return findNodes(findNode(node, "pts") ?? [], "xy")
    .map(readAtPoint)
    .filter((point): point is ParsedKicadSchPoint => point !== null);
}

function parseJunction(node: SExpr[]): ParsedKicadSchJunction | null {
  const at = readAtPoint(findNode(node, "at"));
  if (!at) return null;
  return { uuid: getStringValue(findNode(node, "uuid") ?? [], 1), at };
}

function parseLabel(
  node: SExpr[],
  kind: "global" | null,
): ParsedKicadSchLabel | null {
  const text = getStringValue(node, 1);
  if (text === null) return null;
  const at = readAtPoint(findNode(node, "at"));
  if (!at) return null;
  const rotationDeg = readAtRotation(findNode(node, "at"));
  const shape =
    kind === "global"
      ? (getStringValue(findNode(node, "shape") ?? [], 1) ?? null)
      : null;
  return {
    uuid: getStringValue(findNode(node, "uuid") ?? [], 1),
    text,
    at,
    rotationDeg,
    shape,
  };
}

function parseSheet(
  node: SExpr[],
  warnings: ParsedKicadProjectWarning[],
): ParsedKicadSchSheet | null {
  const at = readAtPoint(findNode(node, "at"));
  if (!at) return null;
  const sizeNode = findNode(node, "size");
  const widthMm = sizeNode ? (getNumberValue(sizeNode, 1) ?? 0) : 0;
  const heightMm = sizeNode ? (getNumberValue(sizeNode, 2) ?? 0) : 0;
  const props: Record<string, string> = {};
  for (const prop of findNodes(node, "property")) {
    const key = getStringValue(prop, 1);
    const value = getStringValue(prop, 2);
    if (key !== null && value !== null) props[key] = value;
  }
  const sheetName = props["Sheetname"] ?? props["Sheet name"] ?? "Sheet";
  const sheetFile = props["Sheetfile"] ?? props["Sheet file"] ?? "";
  if (!sheetFile) {
    warnings.push({
      code: "sheet_missing_file",
      message: `Hierarchical sheet '${sheetName}' missing Sheetfile property.`,
    });
  }
  const pins: ParsedKicadSchSheetPin[] = [];
  for (const pinNode of findNodes(node, "pin")) {
    const name = getStringValue(pinNode, 1);
    const electricalType = getStringValue(pinNode, 2);
    const pinAt = readAtPoint(findNode(pinNode, "at"));
    if (!name || !electricalType || !pinAt) continue;
    pins.push({
      name,
      electricalType,
      at: pinAt,
      rotationDeg: readAtRotation(findNode(pinNode, "at")),
    });
  }
  return {
    uuid: getStringValue(findNode(node, "uuid") ?? [], 1),
    sheetName,
    sheetFile,
    sheetFilePath: sheetFile.replace(/\\/g, "/"),
    instances: readProjectInstances(node).map((row) => ({
      project: row.project,
      path: row.path,
      page: row.page,
    })),
    at,
    size: { widthMm, heightMm },
    pins,
  };
}

function readAtPoint(node: SExpr[] | null): ParsedKicadSchPoint | null {
  if (!node) return null;
  const x = getNumberValue(node, 1);
  const y = getNumberValue(node, 2);
  if (x === null || y === null) return null;
  return { xMm: x, yMm: y };
}

function readAtRotation(node: SExpr[] | null): number {
  if (!node) return 0;
  return getNumberValue(node, 3) ?? 0;
}
