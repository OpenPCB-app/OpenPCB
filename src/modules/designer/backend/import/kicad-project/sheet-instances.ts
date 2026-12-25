/**
 * The sheets of a KiCad project as they are used, not as they are stored: a
 * file that two sheet symbols name is two sheets with their own reference
 * designators, and a file that no sheet symbol names is not in the design.
 *
 * OpenPCB has one sheet, so the instances are laid out in a row.
 */

import {
  type SExpr,
  findNode,
  findNodes,
  getNumberValue,
  getStringValue,
} from "@openpcb/kicad-parsers";
import { ValidationError } from "../../../../../core/contracts/errors";
import type { KicadProjectImportWarning } from "../../../../../sdks/designer";
import type { ParsedKicadPcbFootprint } from "../../../../library/backend/infrastructure/parsers/kicad/kicad-pcb-parser";
import {
  parseKicadSchematic,
  type ParsedKicadSchematic,
  type ParsedKicadSchPoint,
  type ParsedKicadSchSymbol,
} from "../../../../library/backend/infrastructure/parsers/kicad/kicad-schematic-parser";
import { parseProjectFile } from "./errors";
import { kicadImportWarning } from "./report";

export interface SheetInstance {
  /** KiCad's instance path below the root: `` or `/<sheet uuid>/<sheet uuid>`. */
  path: string;
  /** What KiCad puts in front of a local net name: `/` or `/Power/`. */
  name: string;
  /** The sheet's file, with the references and units of this instance. */
  schematic: ParsedKicadSchematic;
  /** Where the sheet starts on OpenPCB's one sheet. */
  offsetXMm: number;
}

export interface KicadSymbolUnit {
  sheet: SheetInstance;
  symbol: ParsedKicadSchSymbol;
}

/** One physical part: every unit that carries its reference designator. */
export interface KicadComponent {
  reference: string;
  /** The definition in the sheet's own `lib_symbols`, as the part uses it. */
  symbolNode: SExpr[] | null;
  units: KicadSymbolUnit[];
}

/** Free space between two sheets: room for symbols that reach past their origin. */
const SHEET_GAP_MM = 101.6;
const MAX_SHEET_INSTANCES = 1000;

/** `files[0]` is the root; the paths are relative to the project folder. */
export function buildSheetInstances(
  files: ReadonlyArray<{ fileName: string; content: string }>,
): { sheets: SheetInstance[]; warnings: KicadProjectImportWarning[] } {
  const parsed = new Map(
    files.map((file) => [
      file.fileName,
      parseProjectFile(file.fileName, () => parseKicadSchematic(file.content)),
    ]),
  );
  const root = rootFile(files, parsed);
  const rootSchematic = parsed.get(root)!;
  const sheets: SheetInstance[] = [];
  const missing: string[] = [];
  const used = new Set<string>();
  let nextXMm = 0;

  const visit = (fileName: string, path: string, name: string, open: string[]) => {
    if (sheets.length >= MAX_SHEET_INSTANCES) {
      throw new ValidationError(
        `The schematic has more than ${MAX_SHEET_INSTANCES} sheets.`,
      );
    }
    used.add(fileName);
    const schematic = instantiate(parsed.get(fileName)!, rootSchematic, path);
    const xs = itemPoints(schematic).map((point) => point.xMm);
    const minXMm = Math.min(...xs, Infinity);
    const offsetXMm =
      sheets.length === 0 || xs.length === 0 ? 0 : gridUp(nextXMm - minXMm);
    nextXMm = Math.max(nextXMm, Math.max(...xs, 0) + offsetXMm + SHEET_GAP_MM);
    sheets.push({ path, name, schematic, offsetXMm });
    for (const child of schematic.hierarchicalSheets) {
      const childFile = resolveSheetFile(child.sheetFilePath, fileName, parsed);
      // A sheet inside itself has no end; KiCad refuses to draw one.
      if (!childFile || open.includes(childFile)) {
        missing.push(`${name}${child.sheetName} (${child.sheetFile})`);
        continue;
      }
      visit(childFile, `${path}/${child.uuid}`, `${name}${child.sheetName}/`, [
        ...open,
        childFile,
      ]);
    }
  };
  visit(root, "", "/", [root]);

  const warnings: KicadProjectImportWarning[] = [];
  if (missing.length > 0) {
    warnings.push(
      kicadImportWarning("sheet_file_missing", { details: { items: missing } }),
    );
  }
  const unused = [...parsed.keys()].filter((fileName) => !used.has(fileName));
  if (unused.length > 0) {
    warnings.push(
      kicadImportWarning("sheet_unreferenced", { details: { items: unused } }),
    );
  }
  for (const fileName of used) {
    for (const warning of parsed.get(fileName)!.warnings) {
      warnings.push({ severity: "info", ...warning });
    }
  }
  return { sheets, warnings };
}

/**
 * The first file, which is the one named like the project, unless another sheet
 * uses it while exactly one file is used by none.
 */
function rootFile(
  files: ReadonlyArray<{ fileName: string }>,
  parsed: ReadonlyMap<string, ParsedKicadSchematic>,
): string {
  const children = new Set(
    [...parsed].flatMap(([fileName, sheet]) =>
      sheet.hierarchicalSheets.map((child) =>
        resolveSheetFile(child.sheetFilePath, fileName, parsed),
      ),
    ),
  );
  const first = files[0]!.fileName;
  const unused = files.filter((file) => !children.has(file.fileName));
  return children.has(first) && unused.length === 1
    ? unused[0]!.fileName
    : first;
}

/** KiCad reads a sheet's file name from the folder of the sheet that uses it. */
function resolveSheetFile(
  file: string,
  usedBy: string,
  parsed: ReadonlyMap<string, unknown>,
): string | null {
  const folder = usedBy.split("/").slice(0, -1);
  for (const base of [folder, []]) {
    const parts: string[] = [...base];
    for (const part of file.split("/")) {
      if (part === "..") parts.pop();
      else if (part !== "." && part !== "") parts.push(part);
    }
    if (parsed.has(parts.join("/"))) return parts.join("/");
  }
  // An absolute path of another computer, or a ZIP without its folders.
  const baseName = file.split("/").at(-1);
  const same = [...parsed.keys()].filter(
    (name) => name.split("/").at(-1) === baseName,
  );
  return same.length === 1 ? same[0]! : null;
}

/** The file with what this instance says about its symbols. */
function instantiate(
  schematic: ParsedKicadSchematic,
  root: ParsedKicadSchematic,
  path: string,
): ParsedKicadSchematic {
  // KiCad 6 keeps the instances of all sheets in the root file.
  const v6 = new Map(root.symbolInstances.map((row) => [row.path, row]));
  const symbolOfInstance = (symbol: ParsedKicadSchSymbol) => {
    const row =
      symbol.instances.find((each) => each.path === `/${root.uuid}${path}`) ??
      v6.get(`${path}/${symbol.uuid}`);
    const reference = row?.reference || symbol.reference;
    const value = row?.value || symbol.value || "";
    const properties = {
      ...symbol.properties,
      Reference: reference,
      Value: value,
      Footprint: row?.footprint || (symbol.properties["Footprint"] ?? ""),
    };
    return {
      ...symbol,
      reference,
      value: withFields(value, properties),
      unit: row?.unit ?? symbol.unit,
      properties,
    };
  };
  return {
    ...schematic,
    symbols: schematic.symbols.map(symbolOfInstance),
    powerSymbols: schematic.powerSymbols.map((power) => {
      const symbol = symbolOfInstance(power.symbol);
      return {
        ...power,
        symbol,
        reference: symbol.reference,
        netName: symbol.value || power.netName,
      };
    }),
  };
}

/** `${Voltage}` in a text stands for that field of the symbol. */
function withFields(text: string, fields: Record<string, string>): string {
  return text.replace(/\$\{([^{}]+)\}/g, (variable, name: string) => {
    const field = Object.keys(fields).find(
      (key) => key === name || key.toUpperCase() === name,
    );
    return field ? fields[field]! : variable;
  });
}

function itemPoints(sheet: ParsedKicadSchematic): ParsedKicadSchPoint[] {
  return [
    ...sheet.symbols.map((symbol) => symbol.at),
    ...sheet.powerSymbols.map((power) => power.at),
    ...sheet.wires.flatMap((wire) => wire.points),
    ...[
      ...sheet.labels,
      ...sheet.globalLabels,
      ...sheet.hierarchicalLabels,
    ].map((label) => label.at),
    ...sheet.hierarchicalSheets.flatMap((child) =>
      child.pins.map((pin) => pin.at),
    ),
  ];
}

/** Whole 1.27 mm steps keep every pin on the grid it was drawn on. */
function gridUp(mm: number): number {
  return Math.ceil(mm / 1.27) * 1.27;
}

/** The symbols of all sheets as parts, with a reference designator each. */
export function collectComponents(sheets: readonly SheetInstance[]): {
  components: KicadComponent[];
  warnings: KicadProjectImportWarning[];
} {
  const components = new Map<string, KicadComponent>();
  const renamed: string[] = [];
  for (const sheet of sheets) {
    const nodes = librarySymbols(sheet.schematic);
    for (const symbol of sheet.schematic.symbols) {
      const symbolNode = nodes.get(symbol.libName ?? symbol.libId) ?? null;
      const isUnitOf = (component: KicadComponent) =>
        component.units.every(
          (unit) =>
            unit.symbol.libId === symbol.libId &&
            unit.symbol.unit !== symbol.unit,
        );
      let reference = symbol.reference;
      let known = components.get(reference);
      for (let n = 1; known && !isUnitOf(known); n += 1) {
        reference = `${symbol.reference}_S${n}`;
        known = components.get(reference);
      }
      if (known) {
        known.units.push({ sheet, symbol });
        continue;
      }
      if (reference !== symbol.reference) renamed.push(reference);
      components.set(reference, {
        reference,
        symbolNode,
        units: [{ sheet, symbol }],
      });
    }
  }
  for (const component of components.values()) {
    const { units, symbolNode } = component;
    units.sort((a, b) => a.symbol.unit - b.symbol.unit);
    component.symbolNode = symbolNode && symbolAsUsed(symbolNode, units);
  }
  return {
    components: [...components.values()],
    warnings:
      renamed.length > 0
        ? [
            kicadImportWarning("refdes_collision_renamed", {
              details: { items: renamed },
            }),
          ]
        : [],
  };
}

/** `lib_symbols` by the name that the symbols of this file use. */
export function librarySymbols(
  schematic: ParsedKicadSchematic,
): Map<string, SExpr[]> {
  const raw = schematic.libSymbolsRaw;
  return new Map(
    (Array.isArray(raw) ? findNodes(raw, "symbol") : []).map((node) => [
      getStringValue(node, 1) ?? "",
      node,
    ]),
  );
}

/** `NAME_<unit>_<body style>`, 0 for what all units or both styles have. */
function readBodyName(body: SExpr[]) {
  const [, unit, style] =
    /_(\d+)_(\d+)$/.exec(getStringValue(body, 1) ?? "") ?? [];
  return { unit: Number(unit ?? 0), style: Number(style ?? 0) };
}

/**
 * The definition with the bodies and pin functions that these units chose, as
 * the normal ones: OpenPCB's symbols have one of each.
 */
function symbolAsUsed(node: SExpr[], units: readonly KicadSymbolUnit[]): SExpr[] {
  const symbols = units.map(({ symbol }) => symbol);
  const alternates = new Map(
    symbols.flatMap(({ pinAlternates }) => Object.entries(pinAlternates)),
  );
  if (alternates.size === 0 && symbols.every((each) => each.bodyStyle === 1)) {
    return node;
  }
  const isNode = (child: SExpr, tag: string): child is SExpr[] =>
    Array.isArray(child) && child[0] === tag;
  const withFunction = (pin: SExpr): SExpr => {
    if (!isNode(pin, "pin")) return pin;
    const chosen = alternates.get(
      getStringValue(findNode(pin, "number") ?? [], 1) ?? "",
    );
    const alternate = findNodes(pin, "alternate").find(
      (each) => getStringValue(each, 1) === chosen,
    );
    if (!alternate) return pin;
    const [, name, type, shape] = alternate;
    return ["pin", type!, shape!, ...pin.slice(3)].map((child) =>
      isNode(child, "name") ? ["name", name!, ...child.slice(2)] : child,
    );
  };
  return node.flatMap((child): SExpr[] => {
    if (!isNode(child, "symbol")) return [child];
    const { unit, style } = readBodyName(child);
    const used = symbols.find((each) => each.unit === unit) ?? symbols[0]!;
    if (style !== 0 && style !== used.bodyStyle) return [];
    const name = getStringValue(child, 1)!.replace(/_\d+$/, "_1");
    return [["symbol", name, ...child.slice(2).map(withFunction)]];
  });
}

export interface KicadSymbolPin {
  name: string;
  number: string;
  /** 0 for a pin that every unit has. */
  unit: number;
  /** Library coordinates, Y up. */
  atMm: { x: number; y: number };
  type: string;
  /** KiCad connects it to the net of its name, wired or not. */
  isGlobalPower: boolean;
}

/** The pins of a `lib_symbols` entry in its normal body style. */
export function readSymbolPins(node: SExpr[]): KicadSymbolPin[] {
  const isPowerSymbol = findNode(node, "power") !== null;
  return findNodes(node, "symbol").flatMap((child) => {
    const { unit, style } = readBodyName(child);
    if (style > 1) return [];
    return findNodes(child, "pin").map((pin) => {
      const at = findNode(pin, "at") ?? [];
      const hide = findNode(pin, "hide");
      // `hide` in KiCad 7, `(hide yes)` from KiCad 8 on.
      const hidden = pin.includes("hide") || (hide !== null && hide[1] !== "no");
      const type = getStringValue(pin, 1) ?? "";
      return {
        name: getStringValue(findNode(pin, "name") ?? [], 1) ?? "",
        number: getStringValue(findNode(pin, "number") ?? [], 1) ?? "",
        unit,
        atMm: { x: getNumberValue(at, 1) ?? 0, y: getNumberValue(at, 2) ?? 0 },
        type,
        isGlobalPower: type === "power_in" && (hidden || isPowerSymbol),
      };
    });
  });
}

/**
 * The board's footprints under the reference designators of their symbols.
 * KiCad links the two by the symbol's instance path; the reference designator
 * only counts for a footprint that names no symbol of this schematic.
 */
export function linkFootprints(
  footprints: readonly ParsedKicadPcbFootprint[],
  components: readonly KicadComponent[],
): ParsedKicadPcbFootprint[] {
  const byPath = new Map<string, string>();
  for (const { reference, units } of components) {
    for (const { sheet, symbol } of units) {
      byPath.set(`${sheet.path}/${symbol.uuid}`, reference);
    }
  }
  const linked = (footprint: ParsedKicadPcbFootprint) =>
    byPath.get(footprint.path ?? "");
  // Linked ones first: the first footprint of a reference is the part's.
  return [
    ...footprints.flatMap((footprint) => {
      const reference = linked(footprint);
      return reference ? [{ ...footprint, reference }] : [];
    }),
    ...footprints.filter((footprint) => !linked(footprint)),
  ];
}
