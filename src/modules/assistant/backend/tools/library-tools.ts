import type { AiTool, AiToolRegistry } from "agentkit/core";
import type {
  AiToolResult,
} from "agentkit/contracts";
import { truncateArray } from "agentkit/core";
import type { CoreBackendModuleContext } from "../../../../core/contracts/modules/backend-module";
import { MODULE_SDK_TOKENS, type AiSourceRef, type LibrarySDK } from "../../../../sdks";

// ─── library_search_components ─────────────────────────────────────────

interface LibrarySearchComponentsInput {
  query: string;
  requirements?: {
    function?: string;
    voltage?: string;
    current?: string;
    package?: string;
    mountType?: string;
    value?: string;
    tolerance?: string;
    tags?: string[];
  };
  limit?: number;
}

interface LibraryResolveBomInput {
  goal?: string;
  defaults?: {
    supplyVoltage?: string;
    blinkRate?: string;
    packagePreference?: string;
  };
  items: Array<{
    role: string;
    query: string;
    quantity?: number;
    value?: string;
    values?: string[];
    attributes?: Record<string, string | string[] | number | boolean>;
    requirements?: LibrarySearchComponentsInput["requirements"];
  }>;
  limitPerItem?: number;
}

interface ComponentHit {
  componentId: string;
  name: string;
  description: string;
  tags: string[];
  isBuiltin: boolean;
  score: number;
  reasons: string[];
  detailAvailable: boolean;
}

interface LibrarySearchComponentsOutput {
  rewrittenQuery: string;
  normalizedRequirements: Record<string, string | string[]>;
  results: ComponentHit[];
  noLocalMatch: boolean;
  genericSuggestions: Array<{
    label: string;
    reason: string;
    availability: "not-installed";
  }>;
  importGuidance: string | null;
}

interface BomResolvedItem {
  role: string;
  requestedQuery: string;
  rewrittenQuery: string;
  quantity: number;
  value: string | null;
  attributes: Record<string, string | string[] | number | boolean>;
  selected: ComponentHit | null;
  alternatives: ComponentHit[];
  assumptions: string[];
  importSuggestions: Array<{
    label: string;
    reason: string;
    availability: "not-installed";
  }>;
  status: "resolved" | "generic-resolved" | "missing";
}

interface LibraryResolveBomOutput {
  goal: string | null;
  defaults: {
    supplyVoltage: string;
    blinkRate: string;
    packagePreference: string;
  };
  items: BomResolvedItem[];
  readyForPlacement: boolean;
  assumptions: string[];
  nextAction: string;
}

interface NormalizedSearchPlan {
  originalQuery: string;
  rewrittenQuery: string;
  normalized: Record<string, string | string[]>;
  searchQueries: string[];
  tags: string[];
  /** Component tags a correct match for the detected family should carry (scoring boost). */
  familyCategoryTags: string[];
  /** Component tags that signal a wrong-category match for the detected family (scoring penalty). */
  familyAvoidTags: string[];
  attributes: Record<string, string | string[] | number | boolean>;
  assumptions: string[];
}

// `categoryTags` = tags a correct match should carry (soft boost); `avoidTags`
// = tags that signal a WRONG category (soft penalty). Category here == tags[0]
// (the library has no category column; see cloud-pack-builder `category:tags[0]`).
// This is what stops a plain "resistor" query resolving to "LDR Photoresistor".
const FAMILY_SYNONYMS: Array<{
  family: string;
  tags: string[];
  patterns: RegExp[];
  categoryTags?: string[];
  avoidTags?: string[];
}> = [
  { family: "led", tags: ["led"], patterns: [/\bleds?\b/i, /light[-\s]?emitting diode/i, /indicator/i] },
  {
    family: "resistor",
    tags: [],
    patterns: [/\bresistors?\b/i],
    categoryTags: ["passive"],
    avoidTags: ["sensor", "photoresistor", "ldr", "thermistor", "varistor", "photodiode"],
  },
  {
    family: "capacitor",
    tags: [],
    patterns: [/\bcapacitors?\b/i, /\bcaps?\b/i],
    categoryTags: ["passive"],
    avoidTags: ["sensor"],
  },
  { family: "transistor", tags: ["transistor"], patterns: [/\btransistors?\b/i, /\bbjt\b/i] },
  { family: "diode", tags: ["diode"], patterns: [/\bdiodes?\b/i] },
  { family: "555 timer", tags: ["timer", "555", "ic"], patterns: [/\b555\b/i, /\bne555\b/i, /\btimers?\b/i] },
  { family: "op-amp", tags: ["op-amp", "opamp", "amplifier"], patterns: [/op[-\s]?amps?/i, /amplifier/i] },
  { family: "regulator", tags: ["regulator", "ldo"], patterns: [/regulators?/i, /\bldo\b/i] },
  { family: "logic", tags: ["logic"], patterns: [/\blogic\b/i, /\binverter\b/i, /\bnand\b/i] },
];

const COLOR_WORDS = new Set(["red", "green", "blue", "yellow", "white", "orange", "amber", "rgb"]);

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .replace(/[^a-z0-9.+µμΩohm-]+/g, " ")
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token, index, all) => token.length > 0 && all.indexOf(token) === index);
}

function detectFamily(
  query: string,
  reqs: Record<string, string | string[]>,
): { family: string; tags: string[]; categoryTags: string[]; avoidTags: string[] } | null {
  const haystack = [query, typeof reqs.function === "string" ? reqs.function : "", ...(Array.isArray(reqs.tags) ? reqs.tags : [])].join(" ");
  for (const candidate of FAMILY_SYNONYMS) {
    if (candidate.patterns.some((pattern) => pattern.test(haystack))) {
      const tags = new Set(candidate.tags);
      if (/\bnpn\b/i.test(haystack)) tags.add("npn");
      if (/\bpnp\b/i.test(haystack)) tags.add("pnp");
      if (/\bnmos\b/i.test(haystack)) tags.add("nmos");
      if (/\bpmos\b/i.test(haystack)) tags.add("pmos");
      return {
        family: candidate.family,
        tags: [...tags],
        categoryTags: candidate.categoryTags ?? [],
        avoidTags: candidate.avoidTags ?? [],
      };
    }
  }
  return null;
}

function extractPassiveValue(query: string): string | null {
  const match = /\b\d+(?:\.\d+)?\s*(?:[kKmM]?\s*(?:Ω|ohm|r)|[pPnNuUµμmM]?\s*[fFhH]|v|ma|a|hz)\b/.exec(query);
  return match ? match[0].replace(/\s+/g, "") : null;
}

function buildSearchPlan(input: LibrarySearchComponentsInput): NormalizedSearchPlan {
  const rawQuery = (input.query ?? "").trim();
  const normalized = normalizeRequirements(input.requirements ?? {});
  const attributes: Record<string, string | string[] | number | boolean> = {};
  const assumptions: string[] = [];
  const tokens = tokenizeQuery(rawQuery);
  const colors = tokens.filter((token) => COLOR_WORDS.has(token));
  if (colors.length > 0) {
    attributes.color = colors.length === 1 ? colors[0]! : colors;
    assumptions.push(`Color (${colors.join(", ")}) is treated as an instance property; the local library uses a generic LED component.`);
  }
  const passiveValue = extractPassiveValue(rawQuery) ?? (typeof normalized.value === "string" ? normalized.value : null);
  if (passiveValue) attributes.value = passiveValue;
  if (typeof normalized.package === "string") attributes.package = normalized.package;
  const family = detectFamily(rawQuery, normalized);
  const tags = new Set<string>(Array.isArray(normalized.tags) ? normalized.tags : []);
  if (family) for (const tag of family.tags) tags.add(tag);
  const searchQueries = new Set<string>();
  if (rawQuery.length > 0) searchQueries.add(rawQuery);
  if (family) searchQueries.add(family.family);
  const meaningfulTokens = tokens.filter((token) => !COLOR_WORDS.has(token) && token !== passiveValue?.toLowerCase());
  if (meaningfulTokens.length > 0) searchQueries.add(meaningfulTokens.join(" "));
  // The library writes "2x03" for "2x3"; and a size it does not have must not hide the parts of that kind.
  const padded = meaningfulTokens.map((token) => token.replace(/^(\d+)x(\d)$/, "$1x0$2"));
  for (const words of [padded, padded.filter((token) => !/\d/.test(token))]) if (words.length > 0) searchQueries.add(words.join(" "));
  const rewrittenQuery = family?.family ?? (meaningfulTokens.join(" ") || rawQuery);
  if (rewrittenQuery.length > 0) searchQueries.add(rewrittenQuery);
  searchQueries.add("");
  return {
    originalQuery: rawQuery,
    rewrittenQuery: rawQuery.length === 0 || rawQuery === "*" ? "(list all)" : rewrittenQuery,
    normalized,
    searchQueries: [...searchQueries],
    tags: [...tags],
    familyCategoryTags: family?.categoryTags ?? [],
    familyAvoidTags: family?.avoidTags ?? [],
    attributes,
    assumptions,
  };
}

function normalizeRequirements(
  reqs: NonNullable<LibrarySearchComponentsInput["requirements"]>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  if (reqs.function) out.function = reqs.function.trim().toLowerCase();
  if (reqs.voltage)
    out.voltage = reqs.voltage.trim().toLowerCase().replace(/\s+/g, "");
  if (reqs.current)
    out.current = reqs.current.trim().toLowerCase().replace(/\s+/g, "");
  if (reqs.package) out.package = reqs.package.trim().toLowerCase();
  if (reqs.mountType) out.mountType = reqs.mountType.trim().toLowerCase();
  if (reqs.value) out.value = reqs.value.trim().toLowerCase();
  if (reqs.tolerance) out.tolerance = reqs.tolerance.trim().toLowerCase();
  if (reqs.tags)
    out.tags = reqs.tags.map((t) => t.trim().toLowerCase()).filter(Boolean);
  return out;
}

function scoreComponent(
  component: {
    name: string;
    description: string;
    tags: string[];
    isBuiltin: boolean;
  },
  query: string,
  normalized: Record<string, string | string[]>,
  familyHints?: { categoryTags: string[]; avoidTags: string[] },
  exactQueries?: string[],
): { score: number; reasons: string[]; isMatch: boolean } {
  const reasons: string[] = [];
  let score = 0;
  const q = query.trim().toLowerCase();
  const queryTokens = tokenizeQuery(q);
  const name = component.name.toLowerCase();
  const desc = component.description.toLowerCase();
  const tags = new Set(component.tags.map((t) => t.toLowerCase()));
  // Name matching runs per candidate query (original + family-rewritten), NOT
  // against the concatenated token soup used below: "led" must score name-exact
  // on the generic "LED" (+5) so it beats "IR LED 5 mm" (+3 contains) — the
  // same trap class as LDR-vs-resistor, but on the name-bonus side.
  const nameCandidates = (exactQueries?.length ? exactQueries : [query])
    .map((candidate) => candidate.trim().toLowerCase())
    .filter(Boolean);
  let nameScore = 0;
  let nameReason: string | null = null;
  // "led" is in "controlled" too: that ranks a part, but does not make it the one that was asked for.
  const isNamed = nameCandidates.some((candidate) => mentions(name, candidate) || mentions(desc, candidate));
  for (const candidate of nameCandidates) {
    if (name === candidate && nameScore < 5) {
      nameScore = 5;
      nameReason = "name exact match";
    } else if (name.includes(candidate) && nameScore < 3) {
      nameScore = 3;
      nameReason = "name contains query";
    } else if (desc.includes(candidate) && nameScore < 1.5) {
      nameScore = 1.5;
      nameReason = "description contains query";
    }
  }
  if (nameReason) {
    score += nameScore;
    reasons.push(nameReason);
  }
  const matchedTokens = queryTokens.filter(
    (token) => mentions(name, token) || mentions(desc, token) || tags.has(token),
  ).length;
  if (matchedTokens > 0) {
    score += matchedTokens;
    reasons.push(`matches ${matchedTokens}/${queryTokens.length} query token(s)`);
  }
  const hasFunction =
    typeof normalized.function === "string" &&
    (name.includes(normalized.function) ||
      desc.includes(normalized.function) ||
      tags.has(normalized.function));
  if (hasFunction) {
    score += 2;
    reasons.push(`matches function "${normalized.function}"`);
  }
  if (
    typeof normalized.voltage === "string" &&
    (name.includes(normalized.voltage) ||
      desc.includes(normalized.voltage) ||
      tags.has(normalized.voltage))
  ) {
    score += 1.5;
    reasons.push(`mentions voltage ${normalized.voltage}`);
  }
  if (
    typeof normalized.package === "string" &&
    (name.includes(normalized.package) ||
      desc.includes(normalized.package) ||
      tags.has(normalized.package))
  ) {
    score += 1;
    reasons.push(`mentions package ${normalized.package}`);
  }
  if (Array.isArray(normalized.tags)) {
    let matched = 0;
    for (const t of normalized.tags) if (tags.has(t)) matched++;
    if (matched > 0) {
      score += matched * 0.5;
      reasons.push(`matches ${matched} required tag(s)`);
    }
  }
  if (familyHints) {
    if (familyHints.categoryTags.some((t) => tags.has(t))) {
      score += 2;
      reasons.push("matches expected category");
    }
    const wrong = familyHints.avoidTags.filter((t) => tags.has(t));
    if (wrong.length > 0) {
      score -= 4;
      reasons.push(`penalised: ${wrong.join(", ")} (wrong category)`);
    }
  }
  if (component.isBuiltin) score += 0.2;
  // Voltage, package and category narrow a choice down; alone they fit any part.
  const isMatch =
    isNamed || hasFunction || matchedTokens * 2 > queryTokens.length;
  return { score, reasons, isMatch };
}

/** A word where it begins, so that "test" is not in "latest"; a number only as a whole; "2x3" also as "2x03". */
function mentions(text: string, token: string): boolean {
  if (/^\d+x\d+$/.test(token)) return new RegExp(`(?<!\\d)0*${token.replace(/0*(\d+)x0*(\d+)/, "$1x0*$2")}(?!\\d)`).test(text);
  const word = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (/^\d+$/.test(token)) return new RegExp(`(?<!\\d)${word}(?!\\d)`).test(text);
  return /\d/.test(token) ? text.includes(token) : new RegExp(`(?<![a-z])${word}`).test(text);
}

/** Words that say nothing about the kind of part. */
const FILLER = /^(?:an?|and|for|in|of|or|the|to|with|[km]?ohms?)$/;

/**
 * What the query asks for and the component does not have: a part number, a rating, a size, or a kind such as
 * "schottky". The value of a passive does not count, since one component stands for all values, and neither does
 * a package code such as 0603.
 */
function unmentionedTokens(query: string, component: ComponentHit): string[] {
  const text = `${component.name} ${component.description} ${component.tags.join(" ")}`.toLowerCase();
  const isPassive = component.tags.includes("passive");
  const isPartNumber = (token: string) => token.length > 3 && /[a-z].*\d|\d.*[a-z].*\d/.test(token);
  const isFamilyWord = (token: string) => FAMILY_SYNONYMS.some(({ patterns }) => patterns.some((pattern) => pattern.test(token)));
  const isDemand = (token: string) => /\d/.test(token)
    ? !/^\d{4}$/.test(token) && (!isPassive || isPartNumber(token))
    : /[a-z]{2}/.test(token) && !COLOR_WORDS.has(token) && !FILLER.test(token) && !isFamilyWord(token);
  return tokenizeQuery(query).filter((token) => isDemand(token) && !mentions(text, token.replace(/(?<=[a-z]{3})s$/, "")));
}

async function searchAndRankComponents(
  library: LibrarySDK,
  input: LibrarySearchComponentsInput,
  limit: number,
): Promise<{
  plan: NormalizedSearchPlan;
  results: ComponentHit[];
  /** The best result, when it is what was asked for and not only has a word in common. */
  match: ComponentHit | null;
  truncated: boolean;
}> {
  const plan = buildSearchPlan(input);
  const isListAll = plan.originalQuery.length === 0 || plan.originalQuery === "*";
  const candidates = new Map<string, Awaited<ReturnType<LibrarySDK["searchComponents"]>>[number]>();
  const tagFilters = plan.tags.length > 0 ? plan.tags : undefined;

  for (const query of plan.searchQueries) {
    const components = await library.searchComponents({
      query: isListAll ? "" : query,
      limit: Math.max(limit * 4, 25),
      tags: query.length === 0 ? tagFilters : undefined,
    });
    for (const component of components) candidates.set(component.id, component);
  }

  const matches = new Set<string>();
  const scored: ComponentHit[] = [...candidates.values()]
    .map((component) => {
      const queryForScore = isListAll ? "" : [plan.originalQuery, plan.rewrittenQuery, plan.tags.join(" ")].join(" ");
      const s = isListAll
        ? { score: 1 + (component.isBuiltin ? 0.2 : 0), reasons: ["listed (no query)"], isMatch: true }
        : scoreComponent(
            component,
            queryForScore,
            plan.normalized,
            {
              categoryTags: plan.familyCategoryTags,
              avoidTags: plan.familyAvoidTags,
            },
            [plan.originalQuery, plan.rewrittenQuery],
          );
      if (s.isMatch) matches.add(component.id);
      return {
        componentId: component.id,
        name: component.name,
        description: component.description,
        tags: component.tags,
        isBuiltin: component.isBuiltin,
        score: s.score,
        reasons: s.reasons,
        detailAvailable: true,
      };
    })
    .filter((hit) => isListAll || (hit.score > 0 && hit.reasons.length > 0))
    // Deterministic tie-break: score desc, then builtin/generic parts first, then
    // name — replaces the old alphabetical DB order that let "LDR" beat "Resistor".
    .sort((a, b) =>
      isListAll
        ? a.name.localeCompare(b.name)
        : Number(matches.has(b.componentId)) - Number(matches.has(a.componentId)) ||
          b.score - a.score ||
          Number(b.isBuiltin) - Number(a.isBuiltin) ||
          a.name.localeCompare(b.name),
    );
  const { items, truncated } = truncateArray(scored, limit);
  const best = items[0];
  return { plan, results: items, match: best && matches.has(best.componentId) ? best : null, truncated };
}

/**
 * Resolve a block-part role (e.g. "resistor", "led") to the best INSTALLED
 * library component id, or `undefined` when nothing is installed. Backs the
 * circuit compiler's `resolveRole` hook — reuses the same family-aware ranker as
 * the search/BOM tools, so a plain "resistor" role never resolves to an LDR.
 * Installed-parts-only: no import fallback, no substitution — `undefined` lets
 * the compiler flag the missing role instead of placing a wrong part.
 */
export async function resolveRoleToComponentId(
  library: LibrarySDK,
  role: string,
): Promise<string | undefined> {
  const { match } = await searchAndRankComponents(library, { query: role }, 1);
  return match?.componentId;
}

function genericSuggestionsFor(
  query: string,
  reqs?: LibrarySearchComponentsInput["requirements"],
): Array<{ label: string; reason: string; availability: "not-installed" }> {
  const q = query.toLowerCase();
  const suggestions: Array<{
    label: string;
    reason: string;
    availability: "not-installed";
  }> = [];
  if (
    q.includes("regulator") ||
    reqs?.function?.toLowerCase().includes("regulator")
  ) {
    const v = (reqs?.voltage ?? "").toLowerCase();
    if (v.includes("3.3")) {
      suggestions.push({
        label: "AMS1117-3.3",
        reason: "Common 3.3V 1A LDO; SOT-223.",
        availability: "not-installed",
      });
      suggestions.push({
        label: "MIC5219-3.3",
        reason: "Low-noise 500mA 3.3V LDO; SOT-23-5.",
        availability: "not-installed",
      });
    } else if (v.includes("5")) {
      suggestions.push({
        label: "AMS1117-5.0",
        reason: "5V LDO; SOT-223.",
        availability: "not-installed",
      });
    } else {
      suggestions.push({
        label: "AMS1117-ADJ",
        reason: "Adjustable LDO regulator.",
        availability: "not-installed",
      });
    }
  }
  return suggestions;
}

export function makeLibrarySearchComponentsTool(
  ctx: CoreBackendModuleContext,
): AiTool<LibrarySearchComponentsInput, LibrarySearchComponentsOutput> {
  return {
    definition: {
      name: "library_search_components",
      version: "1",
      effect: "read",
      capability: "library.read",
      description:
        "Search the local OpenPCB component library by query, or list all installed components when query is omitted. Supports optional requirements (voltage/current/package/etc.). Returns ranked matches paginated by limit (default 10, max 50). If none match, returns generic suggestions and import guidance.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Natural-language description of the component. Omit (or leave empty) to list all installed components.",
          },
          requirements: {
            type: "object",
            properties: {
              function: { type: "string" },
              voltage: { type: "string" },
              current: { type: "string" },
              package: { type: "string" },
              mountType: { type: "string" },
              value: { type: "string" },
              tolerance: { type: "string" },
              tags: { type: "array", items: { type: "string" } },
            },
          },
          limit: { type: "integer", minimum: 1, maximum: 50 },
        },
        required: [],
      },
    },
    async execute(execCtx, input) {
      const library = ctx.sdk.get<LibrarySDK>(MODULE_SDK_TOKENS.LIBRARY);
      const rawQuery = (input.query ?? "").trim();
      const isListAll = rawQuery.length === 0 || rawQuery === "*";
      if (!library) {
        return {
          ok: false,
          data: emptyOutput(rawQuery),
          sources: [],
          warnings: ["Library module not available."],
          truncated: false,
          limits: execCtx.limits,
        };
      }
      const limit = Math.min(input.limit ?? 10, 50);
      const { plan, results: top, match, truncated } = await searchAndRankComponents(
        library,
        input,
        limit,
      );
      const noLocalMatch = match === null;
      const sources: AiSourceRef[] = top.map((h) => ({
        id: `lib_${h.componentId}`,
        kind: "library-component",
        refId: h.componentId,
        label: h.name,
        excerpt: h.description,
      }));
      const output: LibrarySearchComponentsOutput = {
        rewrittenQuery: plan.rewrittenQuery,
        normalizedRequirements: {
          ...plan.normalized,
          ...(Object.keys(plan.attributes).length > 0
            ? { attributes: Object.entries(plan.attributes).map(([key, value]) => `${key}:${Array.isArray(value) ? value.join("/") : String(value)}`) }
            : {}),
        },
        results: top,
        noLocalMatch,
        genericSuggestions:
          noLocalMatch && !isListAll
            ? genericSuggestionsFor(rawQuery, input.requirements)
            : [],
        importGuidance: noLocalMatch
          ? isListAll
            ? "Your local OpenPCB library has no installed components. Use the Library module to import KiCad symbols/footprints or create new components."
            : `No installed component matches${top.length > 0 ? "; the results only have a word in common with the query" : ""}. Use the Library module to import KiCad symbols/footprints or create a new component.`
          : null,
      };
      return {
        ok: true,
        data: output,
        sources,
        warnings: [],
        truncated,
        limits: execCtx.limits,
      };
    },
  };
}

function emptyOutput(query: string): LibrarySearchComponentsOutput {
  return {
    rewrittenQuery: query,
    normalizedRequirements: {},
    results: [],
    noLocalMatch: true,
    genericSuggestions: [],
    importGuidance: null,
  };
}

// ─── library_resolve_bom ───────────────────────────────────────────────

export function makeLibraryResolveBomTool(
  ctx: CoreBackendModuleContext,
): AiTool<LibraryResolveBomInput, LibraryResolveBomOutput> {
  return {
    definition: {
      name: "library_resolve_bom",
      version: "1",
      effect: "read",
      capability: "library.read.bom",
      description:
        "Resolve a multi-item circuit BOM against the local OpenPCB library. Use this for circuit creation/planning before creating a design or placing components. Treat values/colors as instance properties when only generic components exist.",
      inputSchema: {
        type: "object",
        properties: {
          goal: { type: "string" },
          defaults: {
            type: "object",
            properties: {
              supplyVoltage: { type: "string" },
              blinkRate: { type: "string" },
              packagePreference: { type: "string" },
            },
          },
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                role: { type: "string" },
                query: { type: "string" },
                quantity: { type: "integer", minimum: 1, maximum: 50 },
                value: { type: "string" },
                values: { type: "array", items: { type: "string" } },
                attributes: { type: "object" },
                requirements: { type: "object" },
              },
              required: ["role", "query"],
            },
          },
          limitPerItem: { type: "integer", minimum: 1, maximum: 10 },
        },
        required: ["items"],
      },
    },
    async execute(execCtx, input) {
      const library = ctx.sdk.get<LibrarySDK>(MODULE_SDK_TOKENS.LIBRARY);
      if (!library) {
        return {
          ok: false,
          data: emptyBomOutput(input, "Library module not available."),
          sources: [],
          warnings: ["Library module not available."],
          truncated: false,
          limits: execCtx.limits,
        };
      }

      const limitPerItem = Math.min(input.limitPerItem ?? 3, 10);
      const defaults = normalizeBomDefaults(input.defaults);
      const items: BomResolvedItem[] = [];
      const sources: AiSourceRef[] = [];
      for (const item of input.items.slice(0, 30)) {
        const searchInput: LibrarySearchComponentsInput = {
          query: item.query,
          requirements: {
            ...(item.requirements ?? {}),
            value: item.value ?? item.values?.[0] ?? item.requirements?.value,
          },
          limit: limitPerItem,
        };
        const { plan, results, match: selected } = await searchAndRankComponents(
          library,
          searchInput,
          limitPerItem,
        );
        const value = item.value ?? item.values?.join(", ") ?? (typeof plan.attributes.value === "string" ? plan.attributes.value : null);
        const attributes = { ...plan.attributes, ...(item.attributes ?? {}) };
        const unmentioned = selected ? unmentionedTokens(item.query, selected) : [];
        if (selected) {
          sources.push({
            id: `lib_${selected.componentId}`,
            kind: "library-component",
            refId: selected.componentId,
            label: selected.name,
            excerpt: selected.description,
          });
        }
        items.push({
          role: item.role,
          requestedQuery: item.query,
          rewrittenQuery: plan.rewrittenQuery,
          quantity: Math.max(1, Math.min(item.quantity ?? 1, 50)),
          value,
          attributes,
          selected,
          alternatives: results.filter((hit) => hit !== selected),
          assumptions: [
            ...plan.assumptions,
            ...bomItemAssumptions(item.role, attributes, defaults),
            ...(unmentioned.length > 0 ? [`${selected!.name} does not mention ${unmentioned.join(", ")}: it may be only the same kind of part. Check its pins, size and ratings.`] : []),
          ],
          importSuggestions: selected ? [] : genericSuggestionsFor(item.query, item.requirements),
          status: selected
            ? Object.keys(attributes).length > 0 || value || unmentioned.length > 0
              ? "generic-resolved"
              : "resolved"
            : "missing",
        });
      }
      const missing = items.filter((item) => item.status === "missing");
      const assumptions = [
        `Assumed ${defaults.supplyVoltage} supply, ${defaults.blinkRate} target blink rate, and ${defaults.packagePreference} package preference unless you specify otherwise.`,
        "Exact values/colors are carried as instance intent; generic library symbols may be reused.",
      ];
      const output: LibraryResolveBomOutput = {
        goal: input.goal?.trim() || null,
        defaults,
        items,
        readyForPlacement: missing.length === 0,
        assumptions,
        nextAction: missing.length === 0
          ? "Ask the user before creating a new design or placing these components."
          : "Use installed generic alternatives where possible and offer compact import suggestions for missing items.",
      };
      return {
        ok: true,
        data: output,
        sources,
        warnings: missing.map((item) => `No installed component resolved for ${item.role}: ${item.requestedQuery}`),
        truncated: input.items.length > 30,
        limits: execCtx.limits,
      };
    },
  };
}

function normalizeBomDefaults(input: LibraryResolveBomInput["defaults"]): LibraryResolveBomOutput["defaults"] {
  return {
    supplyVoltage: input?.supplyVoltage?.trim() || "5V",
    blinkRate: input?.blinkRate?.trim() || "~1Hz",
    packagePreference: input?.packagePreference?.trim() || "0603 SMD where available",
  };
}

function emptyBomOutput(input: LibraryResolveBomInput, reason: string): LibraryResolveBomOutput {
  return {
    goal: input.goal?.trim() || null,
    defaults: normalizeBomDefaults(input.defaults),
    items: [],
    readyForPlacement: false,
    assumptions: [reason],
    nextAction: reason,
  };
}

function bomItemAssumptions(
  role: string,
  attributes: Record<string, string | string[] | number | boolean>,
  defaults: LibraryResolveBomOutput["defaults"],
): string[] {
  const out: string[] = [];
  if (/led/i.test(role) && attributes.color) out.push("LED color is an instance property, not a separate installed component.");
  if (/resistor|capacitor/i.test(role) && !attributes.package) out.push(`Use ${defaults.packagePreference} if an exact footprint choice is needed.`);
  return out;
}

// ─── library_get_component_detail ──────────────────────────────────────

interface LibraryGetComponentDetailInput {
  componentId: string;
  includeRaw?: boolean;
}

interface LibraryGetComponentDetailOutput {
  component: {
    id: string;
    name: string;
    description: string;
    tags: string[];
    isBuiltin: boolean;
  };
  symbol: {
    id: string;
    name: string;
    referencePrefix: string | null;
    pinCount: number;
    keyPins: Array<{
      number: string | null;
      name: string;
      electricalType: string;
    }>;
    warnings: string[];
  };
  footprint: {
    id: string;
    name: string;
    mountType: string | null;
    padCount: number;
    packageCode: { imperial: string | null; metric: string | null };
    warnings: string[];
  };
  footprintVariants: Array<{
    footprintId: string;
    variantLabel: string;
    isDefault: boolean;
    mountType: string | null;
    padCount: number;
    packageCode: { imperial: string | null; metric: string | null };
  }>;
  provenance: {
    sourceKind: string | null;
    sourceFormat: string | null;
    fileName: string | null;
    importedAt: string | null;
    sourceHash: string | null;
  } | null;
  raw?: unknown;
}

export function makeLibraryGetComponentDetailTool(
  ctx: CoreBackendModuleContext,
  options: { allowRawToolData: boolean },
): AiTool<
  LibraryGetComponentDetailInput,
  LibraryGetComponentDetailOutput | null
> {
  return {
    definition: {
      name: "library_get_component_detail",
      version: "1",
      effect: "read",
      capability: "library.read",
      description:
        'Fetch full compact detail for one installed library component (symbol summary, footprint summary, variants, provenance). `componentId` may be the UUID returned by library_search_components OR the component name (e.g. "ATMEGA16U4-AU"); name lookup falls back to a library search.',
      inputSchema: {
        type: "object",
        properties: {
          componentId: {
            type: "string",
            description:
              "Component UUID (preferred) or exact/partial component name. Name lookup will use library_search_components and pick the best match.",
          },
          includeRaw: { type: "boolean" },
        },
        required: ["componentId"],
      },
    },
    async execute(
      execCtx,
      input,
    ): Promise<AiToolResult<LibraryGetComponentDetailOutput | null>> {
      const library = ctx.sdk.get<LibrarySDK>(MODULE_SDK_TOKENS.LIBRARY);
      if (!library) {
        return {
          ok: false,
          data: null,
          sources: [],
          warnings: ["Library module not available."],
          truncated: false,
          limits: execCtx.limits,
        };
      }

      const warnings: string[] = [];
      const requested = input.componentId.trim();

      // 1. Try direct UUID lookup.
      let resolvedId: string | null = null;
      let directHit = await library.getComponentDetail(requested);
      if (directHit) {
        resolvedId = requested;
      } else {
        // 2. Fall back to a name search (LLMs often pass names instead of UUIDs).
        const candidates = await library.searchComponents({
          query: requested,
          limit: 5,
        });
        if (candidates.length === 0) {
          return {
            ok: false,
            data: null,
            sources: [],
            warnings: [`Component not found: ${requested}`],
            truncated: false,
            limits: execCtx.limits,
          };
        }
        const needle = requested.toLowerCase();
        const exactByName = candidates.find(
          (c) => c.name.toLowerCase() === needle,
        );
        const best = exactByName ?? candidates[0]!;
        if (candidates.length > 1 && !exactByName) {
          warnings.push(
            `"${requested}" matched ${candidates.length} components by name; using "${best.name}" (${best.id}). Other candidates: ${candidates
              .slice(0, 3)
              .filter((c) => c.id !== best.id)
              .map((c) => c.name)
              .join(", ")}.`,
          );
        }
        directHit = await library.getComponentDetail(best.id);
        if (!directHit) {
          return {
            ok: false,
            data: null,
            sources: [],
            warnings: [
              `Component "${best.name}" (${best.id}) listed by search but detail lookup returned null.`,
            ],
            truncated: false,
            limits: execCtx.limits,
          };
        }
        resolvedId = best.id;
      }
      const detail = directHit;

      // Resolve placement detail only for keyPins; never include preview.
      let keyPins: LibraryGetComponentDetailOutput["symbol"]["keyPins"] = [];
      try {
        const placement =
          await library.resolveComponentForPlacement(resolvedId);
        if (placement) {
          keyPins = placement.symbol.pins.slice(0, 8).map((p) => ({
            number: p.number,
            name: p.name,
            electricalType: p.electricalType,
          }));
        }
      } catch {
        // ignore; pin enrichment is best-effort
      }
      const output: LibraryGetComponentDetailOutput = {
        component: {
          id: detail.component.id,
          name: detail.component.name,
          description: detail.component.description,
          tags: detail.component.tags,
          isBuiltin: detail.component.isBuiltin,
        },
        symbol: {
          id: detail.symbol.id,
          name: detail.symbol.name,
          referencePrefix: detail.symbol.referencePrefix,
          pinCount: detail.symbol.pinCount,
          keyPins,
          warnings: detail.symbol.warnings.map((w) => w.message),
        },
        footprint: {
          id: detail.footprint.id,
          name: detail.footprint.name,
          mountType: detail.footprint.mountType,
          padCount: detail.footprint.padCount,
          packageCode: detail.footprint.packageCode,
          warnings: detail.footprint.warnings.map((w) => w.message),
        },
        footprintVariants: detail.footprintVariants.slice(0, 5).map((v) => ({
          footprintId: v.footprintId,
          variantLabel: v.variantLabel,
          isDefault: v.isDefault,
          mountType: v.mountType,
          padCount: v.padCount,
          packageCode: v.packageCode,
        })),
        provenance:
          detail.symbol.provenance ?? detail.footprint.provenance ?? null,
      };
      const truncated = detail.footprintVariants.length > 5;
      if (truncated)
        warnings.push(
          `Showing first 5 of ${detail.footprintVariants.length} footprint variants.`,
        );
      if (input.includeRaw && options.allowRawToolData) {
        output.raw = detail;
      }
      const sources: AiSourceRef[] = [
        {
          id: `lib_${detail.component.id}`,
          kind: "library-component",
          refId: detail.component.id,
          label: detail.component.name,
        },
        {
          id: `sym_${detail.symbol.id}`,
          kind: "symbol",
          refId: detail.symbol.id,
          label: detail.symbol.name,
        },
        {
          id: `fp_${detail.footprint.id}`,
          kind: "footprint",
          refId: detail.footprint.id,
          label: detail.footprint.name,
        },
      ];
      return {
        ok: true,
        data: output,
        sources,
        warnings,
        truncated,
        limits: execCtx.limits,
      };
    },
  };
}

// ─── register entry point ──────────────────────────────────────────────

export function registerLibraryTools(
  registry: AiToolRegistry,
  ctx: CoreBackendModuleContext,
  options: { allowRawToolData: boolean },
): void {
  registry.register(makeLibrarySearchComponentsTool(ctx) as unknown as AiTool);
  registry.register(makeLibraryResolveBomTool(ctx) as unknown as AiTool);
  registry.register(
    makeLibraryGetComponentDetailTool(ctx, options) as unknown as AiTool,
  );
}
