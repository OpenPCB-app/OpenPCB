import type { AiToolDefinition, AiToolResult } from "agentkit/contracts";

export const MAX_MCP_RESULT_CHARS = 24_000;
/** Data keeps this much room even when the warnings alone, which are never cut, fill the limit. */
const MIN_DATA_CHARS = 2_000;
const LONG_TEXT = 4_000;
const SHORT_TEXT = 200;
const MAX_LISTED_CUTS = 20;
/** Tool messages also start with ids the caller sent, so a prefix counts as a code only when it is one of these. */
const MESSAGE_CODE = /^(OPERATION_IDENTITY_CONFLICT|READ_ONLY|UNKNOWN_NATIVE_OPERATION)(?=:|$)/;
/** Reads whose complete data is also a resource; resource reads do not pass through this module and are not cut. */
const COMPLETE_RESOURCE: Record<string, string> = {
  designer_get_schematic_connectivity: "schematic", designer_get_design_summary: "schematic", designer_get_part_detail: "schematic",
  designer_get_pcb_state: "pcb", designer_get_bom: "bom", designer_run_erc: "erc", designer_run_drc: "drc",
};

/** Tools that stop at a limit of their own, where asking for less would not bring the rest. */
const BEYOND_TOOL_LIMIT: Record<string, string> = {
  library_search_components: "Raise limit (at most 50) or use a narrower query to see the rest.",
  library_resolve_bom: "Send the items beyond the first 30 in a further call.",
  library_get_component_detail: "This tool cannot return the remaining footprint variants.",
};

type Fields = Record<string, unknown>;

/**
 * An MCP client receives only `summary` and the JSON of `modelData`, so the call's own verdict has to
 * travel inside `modelData`. A tool field of the same name keeps its place; the call's value then
 * moves to `toolResult`.
 */
export function mcpToolResult(definition: AiToolDefinition, result: AiToolResult): AiToolResult {
  const raw: unknown = JSON.parse(JSON.stringify(result.modelData ?? result.data ?? {}));
  const own: Fields = isFields(raw) ? raw : { data: raw };
  const call = callFields(definition, result, own);
  const data = Object.fromEntries(Object.entries(own).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(call[key])));
  const whole = fold(call, data);
  const modelData = size(whole) <= MAX_MCP_RESULT_CHARS ? whole : cutToFit(definition, call, data);
  return { ...result, summary: String(call.summary), modelData };
}

function callFields(definition: AiToolDefinition, result: AiToolResult, own: Fields): Fields {
  const warnings = result.warnings.filter((warning) => warning.trim());
  const message = result.summary?.trim() || (typeof own.message === "string" && own.message.trim());
  const failure = own.errorMessage ?? (warnings.slice(-3).join(" ") || message || `${definition.name} failed without a message.`);
  const appliedSome = typeof own.appliedCount === "number" && own.appliedCount > 0;
  const status = result.ok ? result.status ?? "ok" : result.status === "partial" && appliedSome ? "partial" : "error";
  return {
    ok: result.ok, status, summary: message || (result.ok ? `${definition.name}: done.` : failure),
    ...(result.ok ? {} : { errorCode: own.errorCode ?? MESSAGE_CODE.exec(String(failure))?.[1] ??
      (status === "partial" ? "partial_result" : "tool_failed"), errorMessage: failure }),
    warnings, truncated: result.truncated,
    ...(result.truncated ? { truncationNotice: definition.effect === "write"
      ? `Only part of the request was taken over; ${appliedSome ? "see the warnings and send the rest in a further call." : "the warnings say how to go on."}`
      : `This is only part of the result. ${BEYOND_TOOL_LIMIT[definition.name] ?? narrowing(definition)}` } : {}),
  };
}

function fold(call: Fields, data: Fields): Fields {
  const shadowed = Object.entries(call).filter(([key]) => key in data);
  return { ...call, ...(shadowed.length ? { toolResult: Object.fromEntries(shadowed) } : {}), ...data };
}

function narrowing(definition: AiToolDefinition): string {
  if (definition.effect === "write") return "The change itself is not affected; read the design for the rest.";
  const { name } = definition;
  if (name === "designer_list_designs") return "The list of openpcb:// resources names every design.";
  const args = Object.keys(definition.inputSchema.properties ?? {}).filter((key) => key !== "designId").join(", ");
  const kind = COMPLETE_RESOURCE[name];
  if (!kind) return `Ask for less with this tool's arguments (${args}).`;
  const complete = `For the rest, read the resource openpcb://design/{designId}/${kind}, which is not cut`;
  if (name === "designer_get_schematic_connectivity") return `For every net with its pins in a short form, call designer_get_pcb_state with include ["nets"]; for one part, designer_get_part_detail. ${complete}.`;
  if (kind !== "schematic" || name === "designer_get_part_detail") return `${complete}.`;
  return `${complete}, or call designer_get_part_detail for one part at a time, by reference or part id.` +
    (args ? ` Setting ${args} to false only leaves that data out.` : "");
}

function cutToFit(definition: AiToolDefinition, call: Fields, data: Fields): Fields {
  const truncationNotice = `Cut to fit ${MAX_MCP_RESULT_CHARS} characters: long lists and texts are shortened, and omittedItems counts what was removed from each list. ` +
    `${call.truncated ? "It was only part of the result before that. " : ""}${narrowing(definition)}`;
  const build = (kept: Fields): Fields => {
    const cuts = listCuts(data, kept);
    const omittedFieldCount = Object.keys(data).length - Object.keys(kept).length;
    return fold({ ...call, truncated: true, truncationNotice,
      ...(cuts.length ? { omittedItems: Object.fromEntries(cuts.slice(0, MAX_LISTED_CUTS)) } : {}),
      ...(cuts.length > MAX_LISTED_CUTS ? { otherShortenedLists: cuts.length - MAX_LISTED_CUTS } : {}), ...(omittedFieldCount ? { omittedFieldCount } : {}) }, kept);
  };
  const limit = Math.max(MAX_MCP_RESULT_CHARS, size(build({})) + MIN_DATA_CHARS);
  const largest = (from: number, cut: (rows: number) => Fields): Fields | null => {
    let best: Fields | null = null;
    for (let low = from, high = limit; low <= high;) {
      const rows = Math.floor((low + high) / 2);
      const candidate = build(cut(rows));
      if (size(candidate) <= limit) { best = candidate; low = rows + 1; } else high = rows - 1;
    }
    return best;
  };
  // Whole rows first; only when single rows are too large are the lists inside them cut as well.
  const shortened = largest(1, (rows) => shorten(data, rows, Infinity, LONG_TEXT) as Fields) ??
    largest(0, (rows) => shorten(data, rows, rows, SHORT_TEXT) as Fields);
  if (shortened) return shortened;
  const kept = shorten(data, 0, 0, SHORT_TEXT) as Fields;
  const bySize = Object.keys(kept).sort((a, b) => Number(a in call) - Number(b in call) || size(kept[b]) - size(kept[a]));
  let excess = size(build(kept)) - limit;
  for (const key of bySize) {
    if (excess <= 0 && size(build(kept)) <= limit) break;
    excess -= size(kept[key]) + size(key) + 2;
    delete kept[key];
  }
  return build(kept);
}

/** Path and missing count of every shortened list, outer lists first. */
function listCuts(whole: Fields, kept: Fields): Array<[string, number]> {
  const cuts: Array<[string, number]> = [];
  const queue: Array<[string, unknown, unknown]> = [["", whole, kept]];
  for (const [path, before, after] of queue) {
    if (Array.isArray(before) && Array.isArray(after)) {
      if (after.length < before.length) cuts.push([path, before.length - after.length]);
      after.forEach((item, index) => queue.push([`${path}[${index}]`, before[index], item]));
    } else if (isFields(before) && isFields(after)) {
      for (const key of Object.keys(after)) queue.push([path ? `${path}.${key}` : key, before[key], after[key]]);
    }
  }
  return cuts;
}

/** `rows` caps outermost lists, `nested` the lists inside them. */
function shorten(value: unknown, rows: number, nested: number, text: number): unknown {
  if (typeof value === "string") {
    if (value.length <= text) return value;
    return `${value.slice(0, /[\uD800-\uDBFF]/.test(value[text - 1]!) ? text - 1 : text)}…`;
  }
  if (Array.isArray(value)) return value.slice(0, rows).map((item) => shorten(item, nested, nested, text));
  if (isFields(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shorten(item, rows, nested, text)]));
  return value;
}

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function size(value: unknown): number { return JSON.stringify(value).length; }
