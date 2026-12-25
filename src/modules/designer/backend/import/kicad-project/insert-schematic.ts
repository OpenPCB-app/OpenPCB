/**
 * Insert schematic entities for a KiCad project import.
 *
 * Inputs: the sheet instances and the parts of the project, with the library
 * placement detail of each part.
 *
 * Inserts directly into the designer schema (`schematicParts`, `schematicPins`,
 * `schematicLabels`, `schematicWires`, `schematicPrimitives`). The caller wraps
 * this in the same transaction as the design-head insert so failures roll back.
 *
 * `resolveSheetNets` says what KiCad connects; labels, sheet pins and power
 * symbols get the names it gives. Every KiCad position goes through the
 * import's one `KicadBoardFrame` (KF1), which turns its Y-down mm into Y-up nm.
 */

import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type {
  DesignerPin,
  DesignerPrimitive,
  DesignerSchematicProjection,
  KicadProjectImportWarning,
} from "../../../../../sdks/designer";
import type {
  LibraryComponentPlacementDetail,
  LibraryUnitPlacement,
} from "../../../../../sdks/library";
import { SegmentGrid } from "../../../../../shared/schematic-routing/segment-grid";
import { insertPart, insertWire } from "../../command-executor";
import {
  buildPins,
  normalizeRotationDeg,
  transformLocalPointNm,
} from "../../commands/place-part";
import { insertPrimitiveRow, primitivePinId } from "../../primitive-store";
import { schematicLabels } from "../../schema";
import type { PersistedPartPayload } from "../../payload-types";
import { KICAD_CANONICAL_FRAME_V1, type KicadBoardFrame } from "./kicad-frame";
import { kicadImportWarning } from "./report";
import {
  type KicadComponent,
  type KicadSymbolUnit,
  type SheetInstance,
  librarySymbols,
  readSymbolPins,
} from "./sheet-instances";
import {
  isOnLine,
  type Line,
  lineFinder,
  type NetNameSource,
  resolveSheetNets,
} from "./sheet-nets";

const NM_PER_MM = 1_000_000;

/**
 * Up to this file version, KiCad 7.0's, a power symbol names its net after its
 * pin; from KiCad 8 on after its value, which the user can edit.
 */
const LAST_VERSION_WITH_POWER_BY_PIN = 20230121;

type DbClient = BetterSQLite3Database<Record<string, unknown>>;
type PointNm = { x: number; y: number };
type RotationDeg = PersistedPartPayload["rotationDeg"] & (0 | 90 | 180 | 270);

export interface SchematicInsertResult {
  partsInserted: number;
  wiresInserted: number;
  wiresDropped: number;
  labelsInserted: number;
  primitivesInserted: number;
  warnings: KicadProjectImportWarning[];
  /** Map of refdes → inserted partId (used by the PCB insert phase). */
  partIdByRefdes: Map<string, string>;
  /** KiCad's net of every inserted pin; equal for connected pins. */
  kicadNetByPinId: Map<string, string>;
  /** By KiCad's net, the name it has there; none where no label names it. */
  kicadNames: ReadonlyMap<string, string>;
}

export interface SchematicInsertOptions {
  designId: string;
  sheets: readonly SheetInstance[];
  components: readonly KicadComponent[];
  /**
   * Resolved placement detail (symbol + footprint + pins) of each part, with
   * its units where `placeUnits` puts them. The caller fetches these from
   * LibrarySDK outside the transaction so this inserter can stay synchronous.
   */
  detailByRefdes: ReadonlyMap<string, LibraryComponentPlacementDetail>;
  /** The import's one KiCad → OpenPCB frame. */
  frame?: KicadBoardFrame;
}

interface PlacedUnits {
  positionNm: PointNm;
  rotationDeg: RotationDeg;
  mirrored: boolean;
  /** Relative to the part, the one with the shared pins first. */
  units: LibraryUnitPlacement[];
}

function schPoint(frame: KicadBoardFrame, sheet: SheetInstance) {
  return (point: { xMm: number; yMm: number }): PointNm =>
    frame.schPoint({ ...point, xMm: point.xMm + sheet.offsetXMm });
}

const pointKey = ({ x, y }: PointNm) => `${x}:${y}`;

function groupBy<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** Where a unit's symbol stands on OpenPCB's sheet. */
function unitPose({ sheet, symbol }: KicadSymbolUnit, frame: KicadBoardFrame) {
  const { rotationDeg, mirrored } = frame.schSymbolTransform(
    symbol.rotationDeg,
    symbol.mirror,
  );
  const positionNm = schPoint(frame, sheet)(symbol.at);
  // OpenPCB stores 0|90|180|270, the only angles KiCad symbols have.
  const turn = normalizeRotationDeg(rotationDeg);
  return {
    positionNm,
    rotationDeg: turn,
    mirrored,
    toWorld: (atMm: PointNm): PointNm => {
      const at = transformLocalPointNm(
        {
          x: Math.round(atMm.x * NM_PER_MM),
          y: Math.round(atMm.y * NM_PER_MM),
        },
        turn,
        mirrored,
      );
      return { x: positionNm.x + at.x, y: positionNm.y + at.y };
    },
  };
}

/** The points of a sheet at which a wire ends or a label sits. */
function wiredPoints(sheet: SheetInstance, frame: KicadBoardFrame): Set<string> {
  const { wires, labels, globalLabels, hierarchicalLabels } = sheet.schematic;
  return new Set(
    [
      ...wires.flatMap((wire) => wire.points),
      ...[...labels, ...globalLabels, ...hierarchicalLabels].map(
        (label) => label.at,
      ),
    ].map((point) => pointKey(schPoint(frame, sheet)(point))),
  );
}

/**
 * A KiCad schematic places the units of a part one by one; here they are one
 * part, so every unit gets its place relative to the first. A pin that all
 * units share is drawn on each of them in KiCad and once here: on the unit
 * where it is wired.
 */
export function placeUnits(
  { units, symbolNode }: KicadComponent,
  frame: KicadBoardFrame,
): PlacedUnits {
  const shared = symbolNode
    ? readSymbolPins(symbolNode).filter((pin) => pin.unit === 0)
    : [];
  const wiredShared = (unit: KicadSymbolUnit) => {
    const wired = wiredPoints(unit.sheet, frame);
    const { toWorld } = unitPose(unit, frame);
    return shared.filter((pin) => wired.has(pointKey(toWorld(pin.atMm)))).length;
  };
  const ordered =
    units.length > 1 && shared.length > 0
      ? [...units].sort((a, b) => wiredShared(b) - wiredShared(a))
      : units;
  const base = unitPose(ordered[0]!, frame);
  return {
    positionNm: base.positionNm,
    rotationDeg: base.rotationDeg,
    mirrored: base.mirrored,
    units: ordered.map((unit) => {
      const pose = unitPose(unit, frame);
      const offset = transformLocalPointNm(
        {
          x: pose.positionNm.x - base.positionNm.x,
          y: pose.positionNm.y - base.positionNm.y,
        },
        normalizeRotationDeg(-base.rotationDeg),
        false,
      );
      const turn = pose.rotationDeg - base.rotationDeg;
      return {
        unit: unit.symbol.unit,
        positionMm: {
          x: (base.mirrored ? -offset.x : offset.x) / NM_PER_MM,
          y: offset.y / NM_PER_MM,
        },
        rotationDeg: normalizeRotationDeg(base.mirrored ? -turn : turn),
        mirrored: pose.mirrored !== base.mirrored,
      };
    }),
  };
}

export function insertSchematicEntities(
  tx: DbClient,
  options: SchematicInsertOptions,
  timestamp: string,
): SchematicInsertResult {
  const { designId, sheets } = options;
  const frame = options.frame ?? KICAD_CANONICAL_FRAME_V1;
  const result: SchematicInsertResult = {
    partsInserted: 0,
    wiresInserted: 0,
    wiresDropped: 0,
    labelsInserted: 0,
    primitivesInserted: 0,
    warnings: [],
    partIdByRefdes: new Map(),
    kicadNetByPinId: new Map(),
    kicadNames: new Map(),
  };
  const warn = (
    code: Parameters<typeof kicadImportWarning>[0],
    items: readonly string[],
  ) => {
    if (items.length === 0) return;
    result.warnings.push(
      kicadImportWarning(code, { details: { items: [...items] } }),
    );
  };
  const wired = new Map(sheets.map((sheet) => [sheet, wiredPoints(sheet, frame)]));

  // ─── Parts + pins ───
  const parts: PersistedPartPayload[] = [];
  const pins: Array<{ sheet: SheetInstance; pin: DesignerPin }> = [];
  const sources: NetNameSource[] = [];
  const turnOf = new Map<NetNameSource, RotationDeg>();
  const unplacedUnits: string[] = [];
  const offBoard: string[] = [];
  /** Where KiCad draws a shared pin once more, on another unit. */
  const repeats: Array<{
    sheet: SheetInstance;
    at: PointNm;
    pinId: string;
    name: string;
  }> = [];
  for (const component of options.components) {
    const { reference, units, symbolNode } = component;
    const detail = options.detailByRefdes.get(reference);
    if (!detail) continue;
    const partId = crypto.randomUUID();
    const pose = placeUnits(component, frame);
    const { symbol } = units[0]!;
    const partPins = buildPins(
      partId,
      detail,
      pose.positionNm,
      pose.rotationDeg,
      pose.mirrored,
    );
    parts.push({
      id: partId,
      componentId: detail.component.id,
      reference,
      value: symbol.value ?? "",
      rotationDeg: pose.rotationDeg,
      mirrored: pose.mirrored,
      positionNm: pose.positionNm,
      symbol: detail.symbol,
      footprint: detail.footprint,
      pins: partPins,
      propertiesJson: JSON.stringify({
        ...symbol.properties,
        ...(symbol.dnp && { dnp: true }),
        ...(!symbol.inBom && { excludeFromBom: true }),
      }),
    });
    result.partIdByRefdes.set(reference, partId);
    if (!symbol.onBoard) offBoard.push(reference);

    const owner = pose.units[0]!.unit;
    const sheetOfUnit = new Map(
      units.map((unit) => [unit.symbol.unit, unit.sheet]),
    );
    for (const pin of partPins) {
      const sheet =
        sheetOfUnit.get(pin.unit) ?? sheetOfUnit.get(owner) ?? units[0]!.sheet;
      pins.push({ sheet, pin });
    }

    const symbolPins = symbolNode ? readSymbolPins(symbolNode) : [];
    const missing = new Set(symbolPins.map((pin) => pin.unit));
    for (const { symbol: placed } of units) missing.delete(placed.unit);
    missing.delete(0);
    if (missing.size > 0) {
      unplacedUnits.push(`${reference} (unit ${[...missing].join(", ")})`);
    }
    for (const unit of units) {
      const { toWorld } = unitPose(unit, frame);
      for (const pin of symbolPins) {
        if (pin.unit !== 0 && pin.unit !== unit.symbol.unit) continue;
        const at = toWorld(pin.atMm);
        const isRepeat = pin.unit === 0 && unit.symbol.unit !== owner;
        const drawn = partPins.find((each) => each.number === pin.number);
        if (isRepeat && drawn) {
          const name = `${reference}.${pin.number} (unit ${unit.symbol.unit})`;
          repeats.push({ sheet: unit.sheet, at, pinId: drawn.id, name });
        }
        if (!pin.isGlobalPower || pin.name === "" || pin.name === "~") continue;
        if (!isRepeat || wired.get(unit.sheet)!.has(pointKey(at))) {
          sources.push({ kind: "power", sheet: unit.sheet, text: pin.name, at });
        }
      }
    }
  }
  warn("schematic_unit_not_placed", unplacedUnits);
  warn("schematic_symbol_not_on_board", offBoard);

  // ─── Names: labels, sheet pins, power symbols ───
  const powerFlags: Array<{ sheet: SheetInstance; at: PointNm; name: string }> =
    [];
  const sheetByPath = new Map(sheets.map((sheet) => [sheet.path, sheet]));
  for (const sheet of sheets) {
    const { schematic } = sheet;
    const toNm = schPoint(frame, sheet);
    for (const [kind, labels] of [
      ["local", schematic.labels],
      ["global", schematic.globalLabels],
      ["hierarchical", schematic.hierarchicalLabels],
    ] as const) {
      for (const { text, at } of labels) {
        if (text.trim()) sources.push({ kind, sheet, text, at: toNm(at) });
      }
    }
    for (const child of schematic.hierarchicalSheets) {
      for (const { name, at, electricalType } of child.pins) {
        sources.push({
          kind: "sheetPin",
          sheet,
          text: name,
          at: toNm(at),
          isOutput: electricalType === "output",
          child: sheetByPath.get(`${sheet.path}/${child.uuid}`) ?? null,
        });
      }
    }
    const nodes = librarySymbols(schematic);
    for (const power of schematic.powerSymbols) {
      const { symbol } = power;
      const node = nodes.get(symbol.libName ?? symbol.libId);
      const { toWorld, rotationDeg } = unitPose({ sheet, symbol }, frame);
      const isFlag = power.libId === "power:PWR_FLAG";
      const symbolPins = node
        ? readSymbolPins(node)
        : [
            {
              name: "",
              number: "",
              atMm: { x: 0, y: 0 },
              type: isFlag ? "power_out" : "power_in",
              isGlobalPower: !isFlag,
            },
          ];
      for (const pin of symbolPins) {
        const at = toWorld(pin.atMm);
        if (pin.isGlobalPower) {
          const byPin =
            (schematic.version ?? 0) <= LAST_VERSION_WITH_POWER_BY_PIN &&
            pin.name !== "" &&
            pin.name !== "~";
          const text = byPin ? pin.name : power.netName;
          const source = { kind: "power", sheet, text, at } as const;
          sources.push(source);
          // A primitive has no mirror flag; the power glyphs are symmetric about it.
          turnOf.set(source, rotationDeg);
        } else if (pin.type === "power_out") {
          powerFlags.push({ sheet, at, name: power.reference });
        }
      }
    }
  }
  const nets = resolveSheetNets(sheets, sources, (sheet, point) =>
    schPoint(frame, sheet)(point),
  );
  result.kicadNames = nets.kicadNames;
  warn("label_scoped", nets.renamed);
  warn("hierarchical_pin_unmatched", nets.unmatched);

  // ─── Pin intent: no-connect markers and power flags ───
  for (const { sheet, pin } of pins) {
    result.kicadNetByPinId.set(pin.id, nets.netAt(sheet, pin.worldPositionNm));
  }
  const placedPins = pins.map(({ pin }) => pin);
  const pinsByKey = groupBy(placedPins, (pin) => pointKey(pin.worldPositionNm));
  const pinsByNet = groupBy(
    placedPins,
    (pin) => result.kicadNetByPinId.get(pin.id)!,
  );
  const undrawn = repeats.map(({ at }) => at);
  const namedNets = new Set(sources.map(({ sheet, at }) => nets.netAt(sheet, at)));
  const looseMarkers: string[] = [];
  for (const sheet of sheets) {
    let loose = 0;
    for (const marker of sheet.schematic.noConnects) {
      const at = schPoint(frame, sheet)(marker);
      const net = nets.netAt(sheet, at);
      let marked = pinsByKey.get(pointKey(at));
      if (!marked && !namedNets.has(net)) {
        // On a wire the marker means the pins the wire leads to.
        marked = pinsByNet.get(net);
        undrawn.push(at);
      }
      if (!marked) loose += 1;
      for (const pin of marked ?? []) pin.electricalIntent = "no_connect";
    }
    if (loose > 0) looseMarkers.push(`${loose} on ${sheet.name}`);
  }
  warn("no_connect_without_pin", looseMarkers);
  const skippedFlags: string[] = [];
  for (const { sheet, at, name } of powerFlags) {
    // The flag says that its net is supplied; the pin next to it carries that.
    const distance = ({ worldPositionNm: p }: DesignerPin) =>
      Math.hypot(p.x - at.x, p.y - at.y);
    const [nearest] = (pinsByNet.get(nets.netAt(sheet, at)) ?? [])
      .filter(
        (pin) =>
          pin.electricalType !== "no_connect" &&
          pin.electricalIntent !== "no_connect",
      )
      .sort((a, b) => distance(a) - distance(b));
    if (nearest) {
      nearest.electricalIntent = "power_source";
      undrawn.push(at);
    } else {
      skippedFlags.push(name);
    }
  }
  warn("erc_flag_skipped", skippedFlags);

  // KiCad wants every drawing of a shared pin on one net; here it is one pin.
  const named = new Set(sources.map(({ at }) => pointKey(at)));
  warn(
    "schematic_nets_differ",
    repeats
      .filter(
        ({ sheet, at, pinId }) =>
          (named.has(pointKey(at)) || wired.get(sheet)!.has(pointKey(at))) &&
          nets.netAt(sheet, at) !== result.kicadNetByPinId.get(pinId),
      )
      .map(({ name }) => name),
  );

  const hasPin = (key: string) => pinsByKey.has(key);
  const all: SchematicDrawing = {
    wires: [
      ...sheets.flatMap((sheet) =>
        sheet.schematic.wires.map((wire) =>
          wire.points.map(schPoint(frame, sheet)),
        ),
      ),
      ...nets.entryWires,
    ],
    sources: sources.filter((source) => !nets.busLabels.has(source)),
  };
  labelOpenEnds(all, hasPin);
  const drawing = dropStubs(all, undrawn.map(pointKey), hasPin);

  for (const part of parts) {
    insertPart(tx, designId, part, timestamp);
    result.partsInserted += 1;
  }

  // ─── Labels and power symbols ───
  const anchors = new Map<string, string>(
    pins.map(({ pin }) => [pointKey(pin.worldPositionNm), pin.id]),
  );
  const insertPrimitive = (primitive: DesignerPrimitive) => {
    insertPrimitiveRow(tx, designId, primitive, timestamp);
    result.primitivesInserted += 1;
    anchors.set(
      pointKey(primitive.positionNm),
      primitivePinId(primitive.id),
    );
  };
  const drawn = new Set<string>();
  // Power symbols first: one that shares its point with a label of its name has
  // to stay, because it names the net before every label.
  const isPower = ({ kind }: NetNameSource) => Number(kind === "power");
  for (const source of [...drawing.sources].sort(
    (a, b) => isPower(b) - isPower(a),
  )) {
    const text = nets.nameOf(source);
    const key = pointKey(source.at);
    // Pins can be stacked, and a sheet pin can lie on a label of its net.
    if (drawn.has(`${key} ${text}`)) continue;
    if (source.kind === "power") {
      const base = {
        id: crypto.randomUUID(),
        positionNm: source.at,
        rotationDeg: turnOf.get(source) ?? 0,
      };
      // Only the exact name: GNDA, and gnd beside GND, are nets of their own.
      insertPrimitive(
        text === "GND"
          ? { ...base, kind: "gnd" }
          : { ...base, kind: "pwr", railText: text },
      );
    } else {
      // The sheet box is not drawn, so an unwired pin of it names nothing.
      if (
        source.kind === "sheetPin" &&
        !wired.get(source.sheet)!.has(key) &&
        !anchors.has(key)
      ) {
        continue;
      }
      tx.insert(schematicLabels)
        .values({
          id: crypto.randomUUID(),
          designId,
          text,
          xNm: source.at.x,
          yNm: source.at.y,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
      result.labelsInserted += 1;
    }
    drawn.add(`${key} ${text}`);
  }

  // ─── Wires ───
  // A wire ends on a pin; where KiCad has none, an unseen junction node holds it.
  const anchorAt = (positionNm: PointNm): string => {
    const known = anchors.get(pointKey(positionNm));
    if (known) return known;
    insertPrimitive({
      id: crypto.randomUUID(),
      kind: "junction",
      positionNm,
      rotationDeg: 0,
    });
    return anchors.get(pointKey(positionNm))!;
  };
  for (const pointsNm of drawing.wires) {
    const [first, last] = [pointsNm[0]!, pointsNm.at(-1)!];
    if (pointKey(first) === pointKey(last)) {
      result.wiresDropped += 1;
      continue;
    }
    insertWire(
      tx,
      designId,
      {
        id: crypto.randomUUID(),
        sourcePinId: anchorAt(first),
        targetPinId: anchorAt(last),
        pointsNm,
      },
      timestamp,
    );
    result.wiresInserted += 1;
  }
  if (result.wiresDropped > 0) {
    warn("wires_dropped_degenerate", [`${result.wiresDropped} of them`]);
  }
  return result;
}

interface SchematicDrawing {
  wires: PointNm[][];
  sources: NetNameSource[];
}

const endsOf = (wire: PointNm[]): [PointNm, PointNm] => [wire[0]!, wire.at(-1)!];

/**
 * In KiCad a label can sit anywhere on a wire that leads nowhere else, or only
 * to a bus, which is not drawn. Here a wire ends at something, so the label goes
 * to the open end.
 */
function labelOpenEnds(
  { wires, sources }: SchematicDrawing,
  hasPin: (key: string) => boolean,
): void {
  const lines = wires.map(endsOf);
  const grid = new SegmentGrid<Line>();
  for (const line of lines) grid.add(line[0], line[1], line);
  const endsAt = groupBy(lines.flat(), pointKey);
  const taken = new Set(sources.map(({ at }) => pointKey(at)));
  const isOpen = (end: PointNm) =>
    endsAt.get(pointKey(end))!.length === 1 &&
    !hasPin(pointKey(end)) &&
    !taken.has(pointKey(end)) &&
    grid.near(end).filter((line) => isOnLine(line, end)).length === 1;
  const stubs = lines
    .flatMap(([from, to]): Array<[PointNm, PointNm]> => [[from, to], [to, from]])
    .filter(([, end]) => isOpen(end));
  const stubAt = lineFinder(stubs);
  for (const source of sources) {
    if (source.kind === "power" || source.kind === "sheetPin") continue;
    const stub = stubAt(source.at);
    if (!stub || taken.has(pointKey(stub[1]))) continue;
    taken.add(pointKey(stub[1]));
    source.at = stub[1];
  }
}

/**
 * A wire that only leads to something not drawn here, a power flag or a pin
 * that another unit has already, would end in nothing, and a power symbol there
 * would touch nothing. They are left out with it.
 */
function dropStubs(
  { wires, sources }: SchematicDrawing,
  undrawn: readonly string[],
  hasPin: (key: string) => boolean,
): SchematicDrawing {
  const [keptWires, keptSources] = [new Set(wires), new Set(sources)];
  const endKeys = (wire: PointNm[]) => endsOf(wire).map(pointKey);
  const wiresAt = groupBy(
    wires.flatMap((wire) => endKeys(wire).map((key) => ({ key, wire }))),
    ({ key }) => key,
  );
  const sourcesAt = groupBy(sources, ({ at }) => pointKey(at));
  const open = [...undrawn];
  for (const key of open) {
    if (hasPin(key)) continue;
    const names = sourcesAt.get(key) ?? [];
    const lines = (wiresAt.get(key) ?? []).filter(({ wire }) =>
      keptWires.has(wire),
    );
    if (lines.length === 0) {
      if (names.every(({ kind }) => kind === "power")) {
        for (const name of names) keptSources.delete(name);
      }
      continue;
    }
    const { wire } = lines[0]!;
    if (lines.length > 1 || names.length > 0) continue;
    const segments = wire
      .slice(1)
      .map((end, i): [PointNm, PointNm] => [wire[i]!, end]);
    const isNamed = sources.some(
      ({ at }) =>
        !endKeys(wire).includes(pointKey(at)) &&
        segments.some((segment) => isOnLine(segment, at)),
    );
    if (isNamed) continue;
    keptWires.delete(wire);
    open.push(...endKeys(wire).filter((end) => end !== key));
  }
  return { wires: [...keptWires], sources: [...keptSources] };
}

/**
 * Post-import check: the pins of the imported schematic must fall into the
 * same nets as in KiCad. OpenPCB joins a wire end to the wire it touches, and
 * KiCad only at a junction, so a schematic that KiCad itself would complain
 * about can come out different.
 */
export function checkImportedNets(
  { nets, parts }: Pick<DesignerSchematicProjection, "nets" | "parts">,
  kicadNetByPinId: ReadonlyMap<string, string>,
): KicadProjectImportWarning | null {
  const labelOfPin = new Map(
    parts.flatMap((part) =>
      part.pins.map((pin) => [
        pin.id,
        `${part.reference}.${pin.number ?? pin.name}`,
      ]),
    ),
  );
  const importedByKicad = new Map<string, string>();
  const wrong = new Set<string>();
  for (const net of nets) {
    const byKicad = new Map<string, string>();
    for (const pinId of net.pinIds) {
      const kicadNet = kicadNetByPinId.get(pinId);
      if (kicadNet && !byKicad.has(kicadNet)) byKicad.set(kicadNet, pinId);
    }
    for (const [kicadNet, pinId] of byKicad) {
      if (byKicad.size > 1 || importedByKicad.has(kicadNet)) {
        wrong.add(`${labelOfPin.get(pinId)} (${net.name})`);
      }
      importedByKicad.set(kicadNet, net.id);
    }
  }
  if (wrong.size === 0) return null;
  return kicadImportWarning("schematic_nets_differ", {
    details: { items: [...wrong] },
  });
}
