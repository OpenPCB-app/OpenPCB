/**
 * KiCad stores a part that only differs in its fields as a derived symbol:
 * `(symbol "2N7002" (extends "BSS138") …)`, without pins or graphics of its own.
 * More than half of KiCad's own symbols are of this kind. The parser package
 * does not follow `extends`, so they are written out here before it reads them.
 *
 * As in KiCad's `LIB_SYMBOL::Flatten`, the child takes over its parent's units and
 * settings, and its own non-empty fields win.
 */
import {
  findNode,
  findNodes,
  getStringValue,
  parseSexpr,
  type SExpr,
} from "@openpcb/kicad-parsers";

export interface FlattenedSymbolLibrary {
  content: string;
  /** Derived symbol → the parent this file does not contain. */
  missingParents: ReadonlyMap<string, string>;
}

const NOTHING_MISSING: ReadonlyMap<string, string> = new Map();

/** Quotes every value, so that a pin number like "01" survives a second parse. */
function write(node: SExpr, isTag = false): string {
  if (Array.isArray(node))
    return `(${node.map((child, i) => write(child, i === 0)).join(" ")})`;
  if (typeof node === "number" || isTag) return String(node);
  const escaped = node.replace(/[\\"\n\r\t]/g, (c) =>
    c === "\n" ? "\\n" : c === "\r" ? "\\r" : c === "\t" ? "\\t" : `\\${c}`,
  );
  return `"${escaped}"`;
}

const tagOf = (node: SExpr): string | null =>
  Array.isArray(node) && typeof node[0] === "string" ? node[0] : null;

/** Settings that appear once; a property counts by its name. */
function settingKey(node: SExpr): string | null {
  const tag = tagOf(node);
  if (tag === null || tag === "symbol" || tag === "extends") return null;
  return tag === "property"
    ? `property:${getStringValue(node as SExpr[]) ?? ""}`
    : tag;
}

function derive(child: SExpr[], parent: SExpr[]): SExpr[] {
  const childName = getStringValue(child) ?? "";
  const parentName = getStringValue(parent) ?? "";
  const own = new Map<string, SExpr>();
  for (const node of child) {
    const key = settingKey(node);
    if (key === null) continue;
    const emptyField =
      tagOf(node) === "property" && !getStringValue(node as SExpr[], 2);
    if (!emptyField) own.set(key, node);
  }
  const inherited = parent.slice(2).flatMap((node): SExpr[] => {
    const key = settingKey(node);
    if (key !== null) return own.has(key) ? [] : [node];
    if (tagOf(node) !== "symbol") return [];
    const unit = node as SExpr[];
    const unitName = getStringValue(unit) ?? "";
    return unitName.startsWith(`${parentName}_`)
      ? [["symbol", childName + unitName.slice(parentName.length), ...unit.slice(2)]]
      : [unit];
  });
  return ["symbol", childName, ...own.values(), ...inherited];
}

export function flattenDerivedSymbols(content: string): FlattenedSymbolLibrary {
  if (!/\(\s*extends\s/.test(content))
    return { content, missingParents: NOTHING_MISSING };
  const library = parseSexpr(content);
  if (!Array.isArray(library))
    return { content, missingParents: NOTHING_MISSING };

  const byName = new Map(
    findNodes(library, "symbol").map((node) => [getStringValue(node) ?? "", node]),
  );
  const missingParents = new Map<string, string>();
  const done = new Map<string, SExpr[]>();
  const resolve = (name: string, chain: ReadonlySet<string>): SExpr[] | null => {
    const known = done.get(name);
    if (known) return known;
    const node = byName.get(name);
    if (!node || chain.has(name)) return null;
    const base = findNode(node, "extends");
    const parentName = base && getStringValue(base);
    let result = node;
    if (parentName) {
      const parent = resolve(parentName, new Set([...chain, name]));
      if (parent) result = derive(node, parent);
      else missingParents.set(name, missingParents.get(parentName) ?? parentName);
    }
    done.set(name, result);
    return result;
  };
  const flat = library.map((node) =>
    tagOf(node) === "symbol"
      ? (resolve(getStringValue(node as SExpr[]) ?? "", new Set()) ?? node)
      : node,
  );
  return { content: write(flat), missingParents };
}
