/**
 * KiCad bus labels: a vector `D[0..7]` or a group `USB{DP DM}`, in which a
 * member may be a vector or the name of a bus alias.
 */

export interface BusMember {
  /** The net label that taps the member: `D3`, `USB.DP`. */
  name: string;
  /**
   * What KiCad pairs members of two joined buses by: the position in a vector,
   * whatever the names, and the name without the prefix in a group.
   */
  keys: string[];
}

const VECTOR = /^([^\s{}[\]]*(?:[~^_]\{[^{}]*\}[^\s{}[\]]*)*)\[(\d+)\.\.(\d+)\]([-+PN}]*)$/;
const GROUP = /^((?:[^\s{}[\]]|[~^_]\{[^{}]*\})*)\{(.*)\}$/;

/** KiCad's way to write characters that a net name must not contain. */
const ESCAPES: Record<string, string> = {
  dblquote: '"',
  quote: "'",
  lt: "<",
  gt: ">",
  backslash: "\\",
  slash: "/",
  bar: "|",
  comma: ",",
  colon: ":",
  space: " ",
  dollar: "$",
  brace: "{",
};
const ESCAPE = new RegExp(`\\{(${Object.keys(ESCAPES).join("|")})\\}`, "g");

/** The text of a label as KiCad shows it. */
export function unescapeLabel(text: string): string {
  return text.replace(ESCAPE, (_, name: string) => ESCAPES[name]!);
}

/** The members of a bus label, or null for the label of a single net. */
export function parseBusLabel(
  text: string,
  aliases: ReadonlyMap<string, readonly string[]>,
): BusMember[] | null {
  const vector = vectorNames(text);
  if (vector) {
    return vector.map((name, i) => ({ name, keys: [`#${i}`, name] }));
  }
  const group = unescapeLabel(text) === text ? GROUP.exec(text) : null;
  // `~{RESET}` is a net name with an overbar, not a group.
  if (!group || /[~^_]$/.test(group[1]!)) return null;
  const prefix = group[1] ? `${group[1]}.` : "";
  return group[2]!
    .split(/\s+/)
    .filter((member) => member !== "")
    .flatMap((member) => aliases.get(member) ?? [member])
    .flatMap((member) => vectorNames(member) ?? [member])
    .map((name) => ({ name: `${prefix}${name}`, keys: [name] }));
}

function vectorNames(text: string): string[] | null {
  const match = VECTOR.exec(text);
  if (!match) return null;
  const [from, to] = [Number(match[2]), Number(match[3])].sort((a, b) => a - b);
  return Array.from(
    { length: to! - from! + 1 },
    (_, i) => `${match[1]}${from! + i}${match[4]}`,
  );
}
