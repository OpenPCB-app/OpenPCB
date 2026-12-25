/**
 * What KiCad connects, sheet by sheet, and the names its nets need here.
 *
 * In KiCad a local label counts on its own sheet, a hierarchical label connects
 * to the sheet pin of the same name one sheet up, a bus carries its members by
 * name, and only global labels and power pins count everywhere. OpenPCB knows
 * one namespace that ignores case. So the nets are worked out by KiCad's rules
 * first, and then every label gets a name that belongs to its net alone.
 *
 * The rules are those of KiCad 7; `docs/pcb-hardening/electrical-validation.md`
 * lists them.
 */

import { SegmentGrid } from "../../../../../shared/schematic-routing/segment-grid";
import { UnionFind } from "../../projection-world";
import { type BusMember, parseBusLabel, unescapeLabel } from "./bus-label";
import type { SheetInstance } from "./sheet-instances";

interface Point {
  x: number;
  y: number;
}

/** From weak to strong, as KiCad picks the name of a net. */
const PRIORITY = {
  sheetPin: 2,
  hierarchical: 3,
  local: 4,
  power: 5,
  global: 6,
} as const;

/** Something that names the net it touches. */
export interface NetNameSource {
  kind: keyof typeof PRIORITY;
  sheet: SheetInstance;
  text: string;
  at: Point;
  /** The sheet a sheet pin leads into, null when its file is missing. */
  child?: SheetInstance | null;
  /** An output of its sheet, which KiCad prefers to other sheet pins. */
  isOutput?: boolean;
}

export interface SheetNets {
  /** The name to show for a label, sheet pin or power symbol. */
  nameOf(source: NetNameSource): string;
  /** Equal for two points that KiCad connects. */
  netAt(sheet: SheetInstance, at: Point): string;
  /** By the net of `netAt`: the full name KiCad gives it, as its files spell it. */
  kicadNames: ReadonlyMap<string, string>;
  /** Labels that got another text than in KiCad: `EN on /Power/ is /Power/EN`. */
  renamed: string[];
  /** Bus labels carry no net of their own and are not drawn here. */
  busLabels: ReadonlySet<NetNameSource>;
  /** Bus entries that join two wires where there is no bus. */
  entryWires: ReadonlyArray<[Point, Point]>;
  /** Hierarchical labels and sheet pins without their counterpart. */
  unmatched: string[];
}

export function resolveSheetNets(
  sheets: readonly SheetInstance[],
  sources: readonly NetNameSource[],
  schPoint: (sheet: SheetInstance, p: { xMm: number; yMm: number }) => Point,
): SheetNets {
  const nets = new UnionFind();
  const sheetKey = new Map(sheets.map((sheet, i) => [sheet, String(i)]));
  const key = (sheet: SheetInstance, at: Point) =>
    `${sheetKey.get(sheet)}|${at.x}:${at.y}`;
  const wireNode = (sheet: SheetInstance, at: Point) => `w|${key(sheet, at)}`;
  const busNode = (sheet: SheetInstance, at: Point) => `b|${key(sheet, at)}`;

  // Lines join at their ends only: KiCad cuts a wire at every junction.
  const wireAt = new Map<SheetInstance, (at: Point) => Line | null>();
  const busAt = new Map<SheetInstance, (at: Point) => Line | null>();
  const aliases = new Map<string, readonly string[]>();
  const entryWires: Array<[Point, Point]> = [];
  for (const sheet of sheets) {
    const { wires, buses, busEntries, busAliases } = sheet.schematic;
    for (const { name, members } of busAliases) aliases.set(name, members);
    const toSegments = (lines: ReadonlyArray<{ xMm: number; yMm: number }[]>) =>
      lines.flatMap((line) => {
        const points = line.map((point) => schPoint(sheet, point));
        return points
          .slice(1)
          .map((point, i): [Point, Point] => [points[i]!, point]);
      });
    const onSheet = toSegments(wires.map((wire) => wire.points));
    const busesOnSheet = toSegments(buses);
    const busOf = lineFinder(busesOnSheet);
    const entriesBefore = entryWires.length;
    for (const entry of toSegments(busEntries)) {
      // Between a wire and a bus an entry is a drawing: names tap the member.
      if (!entry.some((end) => busOf(end))) entryWires.push(entry);
    }
    onSheet.push(...entryWires.slice(entriesBefore));
    for (const [a, b] of onSheet) {
      nets.union(wireNode(sheet, a), wireNode(sheet, b));
    }
    for (const [a, b] of busesOnSheet) {
      nets.union(busNode(sheet, a), busNode(sheet, b));
    }
    wireAt.set(sheet, lineFinder(onSheet));
    busAt.set(sheet, busOf);
  }

  const members = new Map<NetNameSource, BusMember[]>();
  for (const source of sources) {
    const { sheet, kind, text, at } = source;
    const bus = kind === "power" ? null : parseBusLabel(text, aliases);
    if (bus) members.set(source, bus);
    const node = bus ? busNode(sheet, at) : wireNode(sheet, at);
    nets.add(node);
    // A label also sits on the middle of a line; a pin does not.
    const line =
      kind === "sheetPin" || kind === "power"
        ? null
        : (bus ? busAt : wireAt).get(sheet)!(at);
    if (line) {
      nets.union(
        node,
        bus ? busNode(sheet, line[0]) : wireNode(sheet, line[0]),
      );
    }
  }
  // What wires alone connect, before the names join it.
  const wired = new Map(
    sources.map(({ sheet, at }) => {
      const node = wireNode(sheet, at);
      return [node, nets.find(node)];
    }),
  );

  for (const source of sources) {
    const { sheet, kind, text, at } = source;
    const bus = members.has(source);
    const node = bus ? busNode(sheet, at) : wireNode(sheet, at);
    const layer = bus ? "bus" : "net";
    if (kind !== "sheetPin") {
      nets.union(node, `${layer}|${sheetKey.get(sheet)}|${text}`);
    }
    if (bus) continue;
    if (isGlobal(source)) nets.union(node, `global|${text}`);
    const inside = kind === "sheetPin" ? source.child : sheet;
    if (inside && (kind === "sheetPin" || kind === "hierarchical")) {
      nets.union(node, `hier|${sheetKey.get(inside)}|${text}`);
    }
  }

  // Bus members. Two buses that a sheet pin joins may name their members
  // differently, so members are joined by key and not by name.
  const memberKeys = new Map<string, Set<string>>();
  const memberNode = (bus: string, member: string) => `member|${bus}|${member}`;
  const netNode = (sheet: SheetInstance, name: string) =>
    `net|${sheetKey.get(sheet)}|${name}`;
  const sourcesOfBus = new Map<string, NetNameSource[]>();
  for (const source of members.keys()) {
    const root = nets.find(busNode(source.sheet, source.at));
    sourcesOfBus.set(root, [...(sourcesOfBus.get(root) ?? []), source]);
  }
  // The labels on a bus name its members, or its first sheet pin if it has none.
  const drivers = new Set<NetNameSource>();
  const busesByMember = new Map<string, Set<string>>();
  for (const [root, onBus] of sourcesOfBus) {
    const labels = onBus.filter(({ kind }) => kind !== "sheetPin");
    const naming = labels.length > 0 ? labels : [onBus.sort(compareNames)[0]!];
    for (const source of naming) {
      drivers.add(source);
      for (const { name } of members.get(source)!) {
        const node = netNode(source.sheet, name);
        busesByMember.set(node, (busesByMember.get(node) ?? new Set()).add(root));
      }
    }
  }
  for (const [source, bus] of members) {
    const { kind, sheet, at } = source;
    const root = nets.find(busNode(sheet, at));
    const keys = memberKeys.get(root) ?? new Set();
    memberKeys.set(root, keys);
    for (const { name, keys: own } of bus) {
      for (const each of own) {
        keys.add(each);
        nets.union(memberNode(root, own[0]!), memberNode(root, each));
      }
      if (!drivers.has(source)) continue;
      const onSheet = netNode(sheet, name);
      // A sheet pin gives way where another bus of the sheet has the name.
      if (kind === "sheetPin" && busesByMember.get(onSheet)!.size > 1) continue;
      const node = memberNode(root, own[0]!);
      nets.union(node, onSheet);
      if (kind === "global") nets.union(node, `global|${name}`);
    }
  }
  for (const pin of members.keys()) {
    if (pin.kind !== "sheetPin" || !pin.child) continue;
    const parentBus = nets.find(busNode(pin.sheet, pin.at));
    for (const label of members.keys()) {
      if (
        label.kind !== "hierarchical" ||
        label.sheet !== pin.child ||
        label.text !== pin.text
      ) {
        continue;
      }
      const childBus = nets.find(busNode(label.sheet, label.at));
      for (const each of memberKeys.get(parentBus)!) {
        if (memberKeys.get(childBus)!.has(each)) {
          nets.union(memberNode(parentBus, each), memberNode(childBus, each));
        }
      }
    }
  }

  const netAt = (sheet: SheetInstance, at: Point) =>
    nets.find(wireNode(sheet, at));
  const single = sources.filter((source) => !members.has(source));
  const named = single.map((source) => ({
    source,
    net: netAt(source.sheet, source.at),
    wire: wired.get(wireNode(source.sheet, source.at))!,
  }));
  const best = strongestNames(
    named,
    [...members].flatMap(([source, bus]) => {
      const root = nets.find(busNode(source.sheet, source.at));
      return bus.map(({ name, keys }) => ({
        source: { ...source, text: name },
        net: nets.find(memberNode(root, keys[0]!)),
      }));
    }),
  );
  const names = nameNets(named, best);
  return {
    netAt,
    kicadNames: new Map(
      [...best].map(([net, source]) => [net, sheetPath(source) + source.text]),
    ),
    nameOf: (source) => names.get(source)!,
    renamed: [
      ...new Set(
        single
          .filter(
            (source) =>
              source.kind !== "sheetPin" &&
              names.get(source) !== unescapeLabel(source.text),
          )
          .map(
            (source) =>
              `${unescapeLabel(source.text)} on ${source.sheet.name} is ${names.get(source)}`,
          ),
      ),
    ].sort(),
    busLabels: new Set(members.keys()),
    entryWires,
    unmatched: unmatchedPorts(sources),
  };
}

const isGlobal = ({ kind }: NetNameSource) => PRIORITY[kind] >= PRIORITY.power;

interface NamedNet {
  source: NetNameSource;
  net: string;
  /** The wires the name is on, without what other names connect to them. */
  wire: string;
}

/** Local names start with the path of their sheet. */
const sheetPath = (source: NetNameSource) =>
  isGlobal(source) ? "" : source.sheet.name;

const fullName = (source: NetNameSource) =>
  sheetPath(source) + unescapeLabel(source.text);

/**
 * KiCad's choice: the stronger kind, an output among sheet pins, then the sheet
 * closer to the root, which plays no part for a global name.
 */
function compareNames(a: NetNameSource, b: NetNameSource): number {
  const depth = (source: NetNameSource) =>
    isGlobal(source) ? 0 : source.sheet.path.split("/").length;
  const [nameA, nameB] = [fullName(a), fullName(b)];
  return (
    PRIORITY[b.kind] - PRIORITY[a.kind] ||
    Number(b.isOutput ?? false) - Number(a.isOutput ?? false) ||
    depth(a) - depth(b) ||
    (nameA < nameB ? -1 : nameA > nameB ? 1 : 0)
  );
}

/** By net, the label, sheet pin or power symbol that KiCad names it after. */
function strongestNames(
  named: readonly NamedNet[],
  busMembers: ReadonlyArray<Omit<NamedNet, "wire">>,
): Map<string, NetNameSource> {
  // A bus passes its name for a member on, except to a global net.
  const onBus = new Set(busMembers.map(({ net }) => net));
  const best = new Map<string, NetNameSource>();
  for (const { source, net } of [
    ...named.filter(({ source, net }) => isGlobal(source) || !onBus.has(net)),
    ...busMembers,
  ]) {
    const known = best.get(net);
    if (!known || compareNames(source, known) < 0) best.set(net, source);
  }
  return best;
}

/**
 * One name per net, unique without regard to case: the plain text of the label
 * KiCad names the net after, or with the sheet path where that is taken.
 */
function nameNets(
  named: readonly NamedNet[],
  best: ReadonlyMap<string, NetNameSource>,
): Map<NetNameSource, string> {
  // OpenPCB names a net after its ground or power symbol before its labels,
  // and after the first of them in the alphabet.
  const rank = ({ kind, text }: NetNameSource) =>
    kind !== "power" ? 2 : text === "GND" ? 0 : 1;
  const takesBest = ({ source, net }: NamedNet) =>
    source.kind === "sheetPin" ||
    source.kind === "hierarchical" ||
    fullName(source) === fullName(best.get(net)!);
  const firsts = named.filter(takesBest);
  const wiresWithBest = new Set(firsts.map(({ wire }) => wire));
  const bestRank = new Map<string, number>();
  for (const { source, net } of firsts) {
    bestRank.set(net, Math.min(rank(source), bestRank.get(net) ?? 2));
  }
  const seconds = named.filter(
    (entry) => !takesBest(entry) && wiresWithBest.has(entry.wire),
  );
  const wanted = [
    ...[...best].map(([net, source]) => ({ net, source })),
    ...seconds,
  ];
  const netsByText = new Map<string, Set<string>>();
  for (const { net, source } of wanted) {
    const text = unescapeLabel(source.text).toUpperCase();
    netsByText.set(text, (netsByText.get(text) ?? new Set()).add(net));
  }
  const taken = new Map<string, string>();
  const shown = new Map<string, string>();
  const shownKey = (net: string, source: NetNameSource) =>
    `${net}|${fullName(source)}`;
  for (const { net, source } of wanted.sort((a, b) =>
    compareNames(a.source, b.source),
  )) {
    const text = unescapeLabel(source.text);
    const alone = netsByText.get(text.toUpperCase())!.size === 1;
    const name = isGlobal(source) || alone ? text : fullName(source);
    let free = name;
    for (let n = 2; (taken.get(free.toUpperCase()) ?? net) !== net; n += 1) {
      free = `${name}_${n}`;
    }
    taken.set(free.toUpperCase(), net);
    shown.set(shownKey(net, source), free);
  }
  const names = new Map(
    named.map(({ source, net }) => [
      source,
      shown.get(shownKey(net, best.get(net)!))!,
    ]),
  );
  // A second name stays where the first is on the same wires, so that the
  // conflict shows, unless OpenPCB would name the net after it.
  for (const { source, net } of seconds) {
    const name = shown.get(shownKey(net, source))!;
    const order =
      rank(source) - bestRank.get(net)! ||
      name.localeCompare(names.get(source)!);
    if (order > 0) names.set(source, name);
  }
  return names;
}

/** Hierarchical labels and sheet pins that have no counterpart of their name. */
function unmatchedPorts(sources: readonly NetNameSource[]): string[] {
  const port = (sheet: SheetInstance, text: string) => `${sheet.name}${text}`;
  const labels = new Set<string>();
  const pins = new Set<string>();
  for (const { kind, sheet, child, text } of sources) {
    if (kind === "hierarchical" && sheet.path !== "") {
      labels.add(port(sheet, text));
    }
    if (kind === "sheetPin" && child) pins.add(port(child, text));
  }
  return [
    ...[...labels].filter((each) => !pins.has(each)),
    ...[...pins].filter((each) => !labels.has(each)),
  ].sort();
}

export type Line = [Point, Point];

/** Whether a point lies on a line, its ends included. */
export function isOnLine([a, b]: Line, at: Point): boolean {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const [px, py] = [at.x - a.x, at.y - a.y];
  const along = px * dx + py * dy;
  return px * dy === py * dx && along >= 0 && along <= dx * dx + dy * dy;
}

/** Looks up the first of the lines that a point lies on. */
export function lineFinder(lines: readonly Line[]): (at: Point) => Line | null {
  const grid = new SegmentGrid<Line>();
  for (const line of lines) grid.add(line[0], line[1], line);
  return (at) => grid.near(at).find((line) => isOnLine(line, at)) ?? null;
}
