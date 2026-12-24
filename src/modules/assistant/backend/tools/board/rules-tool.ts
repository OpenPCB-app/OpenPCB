import type { AiJsonSchemaObject } from "agentkit/contracts";
import type { AiTool } from "agentkit/core";
import type { DesignerPcbSetDesignRulesCommand, DrcPairKind, DrcRuleCode, DrcRuleConstraint, DrcRuleScope, DrcSeverity, PcbBoardSettings, PcbDiffPair,
  PcbDrcRule, PcbLengthMatchGroup, PcbNetClass } from "../../../../../sdks/designer";
import { ALL_PAIR_KINDS, boardClearanceByPairKind, POUR_KINDS, SCALAR_RULE_KINDS } from "../../../../../shared/drc/rule-compile";
import { createRuleResolver } from "../../../../../shared/drc/rule-resolver";
import { DEFAULT_SEVERITY_BY_CODE, NON_OVERRIDABLE } from "../../../../../shared/drc/severity";
import { below } from "../../../../../shared/pcb-geometry/tolerance";
import { boardTool, readBoard, runBoardEdit, type BoardToolDeps } from "./board-edit";
import { areaBox, BoardInputError, BoardModel, suggest } from "./board-model";
import { AREA_SCHEMA } from "./copper-tool";
import { changedValues, CLEARANCE_FIELDS, contradictions, MINIMUM_FIELDS, newFindings, ruleValues, weakenedChecks, withRules, type Change } from "./rule-checks";

type Fields = Record<string, unknown>;
type Named = { id: string; name: string };
type Numbers = Record<string, number | undefined>;
interface ClassInput extends Fields { name: string; nets?: string[]; new_name?: string; via_protection?: PcbNetClass["defaultViaProtection"]; voltage_v?: number | null }
interface PairInput { p: string; n: string; name?: string; gap_mm?: number; gap_tolerance_mm?: number; max_skew_mm?: number; max_uncoupled_mm?: number; width_mm?: number }
interface GroupInput { name: string; nets?: string[]; target_mm?: number | "longest"; tolerance_mm?: number }
interface RuleInput { name: string; kind?: DrcRuleConstraint["kind"]; value_mm?: number; nets?: string[]; classes?: string[]; layers?: string[]; area?: unknown;
  between?: DrcPairKind[]; priority?: number }
interface Removals { classes?: string[]; move_nets_to?: string; pairs?: string[]; groups?: string[]; rules?: string[] }

/** Tool argument → `PcbNetClass` field, for every number a class carries. */
const CLASS_NUMBERS = { track_width_mm: "traceWidthMm", clearance_mm: "clearanceMm", via_diameter_mm: "viaDiameterMm", via_drill_mm: "viaDrillMm", pair_gap_mm: "diffPairGapMm",
  current_a: "currentA", voltage_v: "voltageV", voltage_min_v: "voltageMinV", voltage_max_v: "voltageMaxV" } as const satisfies Record<string, keyof PcbNetClass>;
const AUTO = "auto";
const UUID_LENGTH = 36;
const ALL_COPPER = "copper_to_copper_mm";
const COPPER_CLEARANCES = ["track_to_track_mm", "track_to_pad_mm", "pad_to_pad_mm", "track_to_via_mm", "via_to_via_mm"];
const MAX_NAMES = 20;
const MAX_CHANGES = 100;
/** Of each kind in one call. */
const MAX_ITEMS = 100;
const MAX_CLASS_ROWS = 40;

const NUMBER: AiJsonSchemaObject = { type: "number", minimum: 0 };
const NAME: AiJsonSchemaObject = { type: "string" };
const NAMES: AiJsonSchemaObject = { type: "array", items: NAME };
const numbers = (names: Iterable<string>) => Object.fromEntries([...names].map((name) => [name, NUMBER]));
/** Lengths by name. The names stand in the description, which keeps the schema small; `planRules` checks them. */
const lengths = (names: Iterable<string>, description: string): AiJsonSchemaObject => ({ type: "object", description: `${description} Keys: ${[...names].join(", ")}.`, additionalProperties: NUMBER });
const list = (description: string, properties: Record<string, AiJsonSchemaObject>, required: string[]): AiJsonSchemaObject =>
  ({ type: "array", maxItems: MAX_ITEMS, description, items: { type: "object", required, additionalProperties: false, properties } });

export function rulesTool(deps: BoardToolDeps): AiTool {
  return boardTool(deps, {
    name: "pcb_set_rules", effect: "write",
    description: "Set the PCB design rules before routing: net classes (track width, clearance, via size), which nets belong to them, board minimums and clearances, DRC severities, scoped rules, " +
      "differential pairs and length matching. One call takes all of it and is one undo step; what you leave out stays as it is. " +
      "Things are found by name: a known name is changed, a new one is created. Nets take patterns, e.g. \"USB_*\". " +
      "Example: {\"classes\": [{\"name\": \"Power\", \"track_width_mm\": 0.8, \"nets\": [\"+5V\", \"VBUS*\"]}]}. " +
      "The result lists every value before and after, the nets each pattern matched, existing copper that is now too narrow, and every check this made weaker. Existing tracks keep their width: change them with pcb_edit_copper. " +
      "Use pcb_set_board for the outline, layers, thickness, copper weight and fabricator; read the rules with designer_get_pcb_state, include: [\"rules\"].",
    properties: {
      classes: list(`Net classes and their nets. What a new class leaves out comes from the default class. The last pattern that matches a net counts. "${AUTO}": the net name chooses again. ` +
        "voltage_v, or voltage_min_v and voltage_max_v, sets the IPC-2221 spacing; voltage_v null ends it. 0 ends pair_gap_mm or current_a.",
        { name: NAME, nets: NAMES, new_name: NAME, ...numbers(Object.keys(CLASS_NUMBERS)), voltage_v: { type: ["number", "null"] }, voltage_min_v: { type: "number" }, voltage_max_v: { type: "number" },
          via_protection: { type: "string", enum: ["none", "tented", "plugged", "filled", "capped"] } }, ["name"]),
      minimums: lengths(Object.keys(MINIMUM_FIELDS), "The least the board accepts."),
      clearances: lengths([ALL_COPPER, ...Object.keys(CLEARANCE_FIELDS)], `For all nets; between two nets the largest of this and their classes counts. ${ALL_COPPER} sets the first five.`),
      temperature_rise_c: { type: "number", exclusiveMinimum: 0, description: "Track heating at current_a (IPC-2221)." },
      severities: { type: "object", description: "DRC rule to severity, e.g. {\"TRACK_DANGLING\": \"warning\"}.", additionalProperties: { type: "string", enum: ["error", "warning", "info", "ignore", "default"] } },
      scoped_rules: list("Rules for nets, classes, layers or an area. All conditions must hold; highest priority wins. Only a clearance can go below the board rules.",
        { name: NAME, kind: { type: "string", enum: ["clearance", ...SCALAR_RULE_KINDS] }, value_mm: NUMBER, nets: NAMES, classes: NAMES, layers: NAMES, area: AREA_SCHEMA,
          between: { type: "array", items: { type: "string", enum: [...ALL_PAIR_KINDS] } }, priority: { type: "integer" } }, ["name"]),
      diff_pairs: list("Differential pairs by their two nets. width_mm goes into a net class of their own.",
        { p: NAME, n: NAME, name: NAME, ...numbers(["gap_mm", "gap_tolerance_mm", "max_skew_mm", "max_uncoupled_mm", "width_mm"]) }, ["p", "n"]),
      length_groups: list("Nets to match in length. target_mm: a length or \"longest\" (default).", { name: NAME, nets: NAMES, target_mm: { type: ["number", "string"] }, tolerance_mm: NUMBER }, ["name"]),
      remove: { type: "object", description: "Delete by name. move_nets_to: the class that takes over.", additionalProperties: false,
        properties: { classes: NAMES, move_nets_to: NAME, pairs: NAMES, groups: NAMES, rules: NAMES } },
    },
    async execute(context, args, designer, input) {
      const board = await readBoard(designer, args);
      const plan = planRules(board, args);
      return runBoardEdit(deps, context, designer, input, { toolName: "pcb_set_rules", before: board, commands: plan.command ? [plan.command] : [], notes: plan.notes,
        describe: (after) => ({ ...plan.matches, ...ruleReport(board, after) }) });
    },
  });
}

interface RulePlan { command: DesignerPcbSetDesignRulesCommand | null; matches: Fields; notes: string[] }

function planRules(model: BoardModel, args: Fields): RulePlan {
  const next = structuredClone(model.pcb.board);
  // Name lookups below must see the classes this same call creates and the nets it moves.
  const draft = () => new BoardModel({ ...model.pcb, board: next }, model.courtyards);
  const assignments = next.perNetClassAssignments ??= {};
  // Pairs, groups and rules go first, so that one call can replace them. A class goes last: its nets can move to one that this call creates.
  const { classes: goneClasses = [], move_nets_to: replacement, pairs: gonePairs = [], groups: goneGroups = [], rules: goneRules = [] } = (args.remove ?? {}) as Removals;
  if (replacement !== undefined && !goneClasses.length) throw new BoardInputError("remove.move_nets_to needs remove.classes. To move nets between classes, name them in classes[].nets.");
  const pairs = next.diffPairs = without("differential pair", next.diffPairs ?? [], gonePairs);
  const groups = next.lengthMatchGroups = without("length group", next.lengthMatchGroups ?? [], goneGroups);
  const rules = next.drcRules = without("scoped rule", next.drcRules ?? [], goneRules);

  const classes = (args.classes ?? []) as ClassInput[];
  for (const item of classes) setClass(next, item);
  const matches = assignNets(model, next, classes);
  for (const item of (args.diff_pairs ?? []) as PairInput[]) setPair(draft(), next, pairs, item);
  for (const item of (args.length_groups ?? []) as GroupInput[]) setGroup(model, groups, item);
  for (const item of (args.scoped_rules ?? []) as RuleInput[]) setScopedRule(model, next, rules, item);

  const minimums = (args.minimums ?? {}) as Numbers;
  const { [ALL_COPPER]: copper, ...clearances } = (args.clearances ?? {}) as Numbers;
  checkKeys("minimums", minimums, MINIMUM_FIELDS);
  checkKeys("clearances", clearances, { [ALL_COPPER]: true, ...CLEARANCE_FIELDS });
  const five = copper === undefined ? {} : Object.fromEntries(COPPER_CLEARANCES.map((name) => [name, copper]));
  next.designRules = withRules(withRules(next.designRules, MINIMUM_FIELDS, minimums), CLEARANCE_FIELDS, { ...five, ...clearances });
  if (args.temperature_rise_c !== undefined) next.designRules.electrical = { ...next.designRules.electrical, tempRiseC: args.temperature_rise_c as number };
  next.drcSeverityOverrides = severities(next, (args.severities ?? {}) as Record<string, string>);

  for (const name of goneClasses) removeClass(draft(), next, assignments, name, replacement);

  const broken = newFindings(contradictions(model), contradictions(draft()));
  if (broken.length) throw new BoardInputError(`These rules contradict each other: ${broken.slice(0, 6).join(" ")}${broken.length > 6 ? ` And ${broken.length - 6} more.` : ""}`);

  const changed = (key: keyof PcbBoardSettings, empty?: unknown) => JSON.stringify(next[key] ?? empty) !== JSON.stringify(model.pcb.board[key] ?? empty);
  const command: DesignerPcbSetDesignRulesCommand = { type: "pcb_set_design_rules",
    ...(changed("designRules") ? { designRules: next.designRules } : {}), ...(changed("netClasses") ? { netClasses: next.netClasses } : {}),
    ...(changed("perNetClassAssignments", {}) ? { perNetClassAssignments: assignments } : {}), ...(changed("lengthMatchGroups", []) ? { lengthMatchGroups: next.lengthMatchGroups } : {}),
    ...(changed("drcSeverityOverrides", {}) ? { drcSeverityOverrides: next.drcSeverityOverrides } : {}), ...(changed("drcRules", []) ? { drcRules: next.drcRules } : {}),
    ...(changed("diffPairs", []) ? { diffPairs: next.diffPairs } : {}) };
  const notes = next.fabricator === "custom" ? ["The fabricator is \"custom\", so no value was compared with a fab limit. Set one with pcb_set_board."] : [];
  return { command: Object.keys(command).length > 1 ? command : null, matches, notes };
}

function checkKeys(argument: string, given: object, known: object): void {
  const unknown = Object.keys(given).find((key) => !Object.hasOwn(known, key));
  if (unknown) throw new BoardInputError(`${argument} has no ${unknown}. It takes: ${Object.keys(known).join(", ")}.`);
}

function byName<T extends Named>(items: readonly T[], name: string): T | undefined {
  const wanted = name.trim().toLowerCase();
  if (!wanted) throw new BoardInputError("A name is empty.");
  const found = items.filter((item) => item.name.trim().toLowerCase() === wanted);
  if (found.length > 1) throw new BoardInputError(`${name} is not unique: ${found.length} carry it. Use an id: ${found.map((item) => item.id).join(", ")}.`);
  // The ids of the first classes are words, such as "power", which another class can be called.
  return found[0] ?? items.find((item) => item.id === name && name.length === UUID_LENGTH);
}

/** The name for something new. */
function freeName(what: string, items: readonly Named[], name: string, self?: Named): string {
  if (name.trim().toLowerCase() === AUTO) throw new BoardInputError(`"${AUTO}" stands for "the net name chooses", so a ${what} cannot be called that.`);
  const taken = byName(items, name);
  if (taken && taken !== self) throw new BoardInputError(`There is a ${what} ${taken.name} already.`);
  return name.trim();
}

function classNamed(board: PcbBoardSettings, name: string): PcbNetClass {
  const found = byName(board.netClasses, name);
  if (!found) throw new BoardInputError(`No net class ${name}.${suggest(name, board.netClasses.map((item) => item.name))} Create it in classes, with at least one value.`);
  return found;
}

function without<T extends Named>(what: string, items: T[], names: readonly string[]): T[] {
  const gone = new Set(names.map((name) => {
    const found = byName(items, name);
    if (!found) throw new BoardInputError(`No ${what} ${name}.${suggest(name, items.map((item) => item.name))}`);
    return found.id;
  }));
  return items.filter((item) => !gone.has(item.id));
}

function setClass(board: PcbBoardSettings, input: ClassInput): void {
  const { name: _wanted, nets: _nets, ...values } = input;
  const isEmpty = !Object.keys(values).length;
  if (isAuto(input)) {
    if (!isEmpty || !input.nets) throw new BoardInputError(`"${AUTO}" is not a class: give it nets only.`);
    return;
  }
  // A class made from a name alone would be a misspelt one.
  let target = isEmpty ? classNamed(board, input.name) : byName(board.netClasses, input.name);
  if (!target) {
    if (input.new_name !== undefined) throw new BoardInputError(`No net class ${input.name} to rename.${suggest(input.name, board.netClasses.map((item) => item.name))}`);
    const { id: _id, name: _name, diffPairGapMm: _gap, voltageV: _v, voltageMinV: _min, voltageMaxV: _max, currentA: _a, ...base } = board.netClasses[0]!;
    target = { ...base, id: crypto.randomUUID(), name: input.name.trim() };
    board.netClasses.push(target);
  }
  if (input.new_name !== undefined) target.name = freeName("class", board.netClasses, input.new_name, target);
  if (input.via_protection) target.defaultViaProtection = input.via_protection;
  if ((input.voltage_min_v === undefined) !== (input.voltage_max_v === undefined)) throw new BoardInputError(`Class ${input.name}: voltage_min_v and voltage_max_v belong together.`);
  if ((input.voltage_min_v as number) > (input.voltage_max_v as number)) throw new BoardInputError(`Class ${input.name}: voltage_min_v ${input.voltage_min_v} is above voltage_max_v ${input.voltage_max_v}.`);
  if (input.voltage_v != null && input.voltage_min_v !== undefined) throw new BoardInputError(`Class ${input.name}: give a constant voltage_v or a range, not both.`);
  if (input.voltage_v !== undefined) { delete target.voltageMinV; delete target.voltageMaxV; }
  if (input.voltage_min_v !== undefined) delete target.voltageV;
  for (const [argument, key] of Object.entries(CLASS_NUMBERS)) if (input[argument] !== undefined) target[key] = input[argument] as number;
  // 0 V is a voltage: it counts against the 48 V of another net.
  if (input.voltage_v === null) delete target.voltageV;
  // Neither means anything as a value, so 0 is how to take one away.
  if (target.diffPairGapMm === 0) delete target.diffPairGapMm;
  if (target.currentA === 0) delete target.currentA;
}

const isAuto = ({ name }: ClassInput) => name.trim().toLowerCase() === AUTO;

function assignNets(model: BoardModel, board: PcbBoardSettings, inputs: readonly ClassInput[]): Fields {
  const assignments = board.perNetClassAssignments!;
  const claims = new Map<string, Array<{ pattern: string; to: string }>>();
  const rows = inputs.flatMap((input) => {
    const { nets = [], new_name: renamed } = input;
    const target = isAuto(input) || !nets.length ? null : classNamed(board, renamed ?? input.name);
    return nets.map((pattern) => {
      const ids = model.netsMatching(pattern);
      for (const id of ids) {
        claims.set(id, [...(claims.get(id) ?? []), { pattern, to: target?.name ?? AUTO }]);
        if (target) assignments[id] = target.id; else delete assignments[id];
      }
      return { nets: pattern, class: target?.name ?? AUTO, matched: ids.length, names: capped(ids.map((id) => model.netName(id)!)) };
    });
  });
  const twice = [...claims].filter(([, found]) => found.length > 1).map(([id, found]) => ({ net: model.netName(id), patterns: found.map(({ pattern, to }) => `${pattern} → ${to}`), now: found.at(-1)!.to }));
  return { ...(rows.length ? { assigned: rows } : {}), ...(twice.length ? { matched_more_than_once: twice.slice(0, MAX_NAMES), ...(twice.length > MAX_NAMES ? { matched_more_than_once_left_out: twice.length - MAX_NAMES } : {}) } : {}) };
}

function setPair(draft: BoardModel, board: PcbBoardSettings, pairs: PcbDiffPair[], input: PairInput): void {
  const [pNetId, nNetId] = [draft.netId(input.p), draft.netId(input.n)];
  if (pNetId === nNetId) throw new BoardInputError(`A pair needs two nets; ${input.p} and ${input.n} are the same one.`);
  const members = new Set([pNetId, nNetId]);
  let pair = pairs.find((item) => members.has(item.pNetId) && members.has(item.nNetId));
  if (!pair) {
    const taken = pairs.find((item) => members.has(item.pNetId) || members.has(item.nNetId));
    if (taken) throw new BoardInputError(`${draft.netName(taken.pNetId)} and ${draft.netName(taken.nNetId)} are a pair already (${taken.name}). A net belongs to one pair; remove that one first.`);
    pair = { id: crypto.randomUUID(), name: `${draft.netName(pNetId)} / ${draft.netName(nNetId)}`, pNetId, nNetId };
    pairs.push(pair);
  }
  Object.assign(pair, { pNetId, nNetId }, input.name === undefined ? {} : { name: freeName("pair", pairs, input.name, pair) }, input.gap_mm === undefined ? {} : { gapMm: input.gap_mm },
    input.gap_tolerance_mm === undefined ? {} : { gapTolMm: input.gap_tolerance_mm }, input.max_skew_mm === undefined ? {} : { maxSkewMm: input.max_skew_mm },
    input.max_uncoupled_mm === undefined ? {} : { maxUncoupledMm: input.max_uncoupled_mm });
  const current = draft.netClass(pNetId);
  const nets = Object.keys(draft.pcb.netNames).filter((id) => draft.netClass(id).id === current.id);
  const isOwn = current.id !== board.netClasses[0]!.id && nets.length === 2 && nets.every((id) => members.has(id));
  if (!isOwn && input.width_mm === undefined) return;
  if (!isOwn && byName(board.netClasses, pair.name)) throw new BoardInputError(`Class ${pair.name} exists but does not hold exactly ${input.p} and ${input.n}. Set the width in classes.`);
  const target = isOwn ? board.netClasses.find((item) => item.id === current.id)! : { ...current, id: crypto.randomUUID(), name: pair.name };
  if (input.width_mm !== undefined) target.traceWidthMm = input.width_mm;
  if (input.gap_mm !== undefined || !isOwn) target.diffPairGapMm = pair.gapMm;
  if (isOwn) return;
  board.netClasses.push(target);
  for (const id of members) board.perNetClassAssignments![id] = target.id;
}

function setGroup(model: BoardModel, groups: PcbLengthMatchGroup[], input: GroupInput): void {
  let group = byName(groups, input.name);
  if (!group) {
    if (!input.nets?.length || input.tolerance_mm === undefined) throw new BoardInputError(`Length group ${input.name} is new, so it needs nets and tolerance_mm.`);
    group = { id: crypto.randomUUID(), name: input.name.trim(), netIds: [], target: { kind: "longest" }, toleranceMm: input.tolerance_mm };
    groups.push(group);
  }
  if (input.nets) group.netIds = [...new Set(input.nets.flatMap((pattern) => model.netsMatching(pattern)))];
  if (input.tolerance_mm !== undefined) group.toleranceMm = input.tolerance_mm;
  if (typeof input.target_mm === "number") group.target = { kind: "absolute", mm: input.target_mm };
  else if (input.target_mm === "longest") group.target = { kind: "longest" };
  else if (input.target_mm !== undefined) throw new BoardInputError(`Length group ${input.name}: target_mm is a number or "longest".`);
}

function setScopedRule(model: BoardModel, board: PcbBoardSettings, rules: PcbDrcRule[], input: RuleInput): void {
  let rule = byName(rules, input.name);
  if (!rule) {
    if (!input.kind || input.value_mm === undefined) throw new BoardInputError(`Scoped rule ${input.name} is new, so it needs kind and value_mm.`);
    rule = { id: crypto.randomUUID(), name: input.name.trim(), enabled: true, priority: 0, scopes: [], constraint: { kind: "clearance", mm: 0 } };
    rules.push(rule);
  }
  const kind = input.kind ?? rule.constraint.kind;
  const value = input.value_mm ?? (rule.constraint.kind === "clearance" ? rule.constraint.mm : rule.constraint.minMm);
  rule.constraint = kind === "clearance" ? { kind, mm: value } : { kind, minMm: value };
  if (input.between && kind !== "clearance") throw new BoardInputError(`Scoped rule ${input.name}: between belongs to a clearance rule, not to ${kind}.`);
  for (const key of ["nets", "classes", "layers", "between"] as const) {
    if (input[key]?.length === 0) throw new BoardInputError(`Scoped rule ${input.name}: ${key} is empty, so the rule would hold nowhere. Leave ${key} out to have no such condition.`);
  }
  const area = areaBox(input.area);
  const scopes: DrcRuleScope[] = [
    ...(input.nets ? [{ kind: "net" as const, netIds: [...new Set(input.nets.flatMap((pattern) => model.netsMatching(pattern)))] }] : []),
    ...(input.classes ? [{ kind: "netClass" as const, netClassIds: input.classes.map((name) => classNamed(board, name).id) }] : []),
    ...(input.layers ? [{ kind: "layer" as const, layers: input.layers.map((name) => model.layer(name)) }] : []),
    ...(area ? [{ kind: "area" as const, polygonMm: [{ x: area.minX, y: area.minY }, { x: area.maxX, y: area.minY }, { x: area.maxX, y: area.maxY }, { x: area.minX, y: area.maxY }] }] : []),
    ...(input.between ? [{ kind: "pairKind" as const, pairKinds: input.between }] : []),
  ];
  const given = new Set(scopes.map((scope) => scope.kind));
  rule.scopes = [...rule.scopes.filter((scope) => !given.has(scope.kind)), ...scopes];
  if (input.priority !== undefined) rule.priority = input.priority;
}

function severities(board: PcbBoardSettings, inputs: Record<string, string>): PcbBoardSettings["drcSeverityOverrides"] {
  const next = { ...board.drcSeverityOverrides };
  for (const [rule, severity] of Object.entries(inputs)) {
    const code = rule.trim().toUpperCase() as DrcRuleCode;
    if (!Object.hasOwn(DEFAULT_SEVERITY_BY_CODE, code)) {
      const words = new Set(code.split("_"));
      const near = Object.keys(DEFAULT_SEVERITY_BY_CODE).map((name) => ({ name, shared: name.split("_").filter((word) => words.has(word)).length })).filter(({ shared }) => shared).sort((a, b) => b.shared - a.shared);
      throw new BoardInputError(`No DRC rule ${rule}.${near.length ? ` Did you mean: ${near.slice(0, 6).map(({ name }) => name).join(", ")}?` : ""} designer_run_drc names the rule of each finding.`);
    }
    if (NON_OVERRIDABLE.has(code)) throw new BoardInputError(`${code} always stays an error and cannot be changed. Fix what it finds.`);
    if (severity === "default") delete next[code]; else next[code] = severity as DrcSeverity | "ignore";
  }
  return next;
}

function removeClass(draft: BoardModel, board: PcbBoardSettings, assignments: Record<string, string>, name: string, replacement?: string): void {
  const gone = classNamed(board, name);
  if (gone.id === board.netClasses[0]!.id) throw new BoardInputError(`${gone.name} is the default class of this board, for every net without another one. It can be changed or renamed, not deleted.`);
  const nets = Object.keys(draft.pcb.netNames).filter((id) => draft.netClass(id).id === gone.id);
  const scoped = (board.drcRules ?? []).filter((rule) => rule.scopes.some((scope) => scope.kind === "netClass" && scope.netClassIds.includes(gone.id)));
  if (!replacement && (nets.length || scoped.length)) {
    const users = [nets.length ? `${nets.length} net(s): ${capped(nets.map((id) => draft.netName(id)!)).join(", ")}` : "", scoped.length ? `scoped rule(s) ${scoped.map((rule) => rule.name).join(", ")}` : ""];
    throw new BoardInputError(`Class ${gone.name} is in use by ${users.filter(Boolean).join(" and ")}. Say which class takes over: move_nets_to.`);
  }
  if (replacement) {
    const target = classNamed(board, replacement);
    if (target.id === gone.id) throw new BoardInputError(`Class ${gone.name} cannot take over from itself.`);
    for (const id of nets) assignments[id] = target.id;
    for (const rule of scoped) rule.scopes = rule.scopes.map((scope) => scope.kind === "netClass" ? { ...scope, netClassIds: [...new Set(scope.netClassIds.map((id) => id === gone.id ? target.id : id))] } : scope);
  }
  for (const [id, classId] of Object.entries(assignments)) if (classId === gone.id) delete assignments[id];
  board.netClasses = board.netClasses.filter((item) => item.id !== gone.id);
}

function capped(names: readonly string[]): string[] {
  return names.length > MAX_NAMES ? [...names.slice(0, MAX_NAMES), `… ${names.length - MAX_NAMES} more`] : [...names];
}

/** A new or deleted row shows all its values once; a kept one only the values that moved. */
function changedRows<T extends Named>(kind: string, before: readonly T[] = [], after: readonly T[] = [], values: (item: T) => Fields): Change[] {
  const old = new Map(before.map((item) => [item.id, item]));
  const now = new Set(after.map((item) => item.id));
  return [
    ...after.flatMap((item) => {
      const was = old.get(item.id);
      return was ? changedValues({ name: was.name, ...values(was) }, { name: item.name, ...values(item) }, `${kind} ${item.name} `) : [{ what: `${kind} ${item.name}`, before: null, after: values(item) }];
    }),
    ...before.filter((item) => !now.has(item.id)).map((item) => ({ what: `${kind} ${item.name}`, before: values(item), after: null })),
  ];
}

function classValues(item: PcbNetClass): Fields {
  return { ...Object.fromEntries(Object.entries(CLASS_NUMBERS).flatMap(([name, key]) => item[key] === undefined ? [] : [[name, item[key]]])), via_protection: item.defaultViaProtection };
}

export function ruleChanges(before: BoardModel, after: BoardModel): Change[] {
  const [was, is] = [before.pcb.board, after.pcb.board];
  const netNames = (ids: readonly string[]) => capped(ids.map((id) => after.netName(id)!));
  const scopeValues = (model: BoardModel) => (rule: PcbDrcRule): Fields => ({ kind: rule.constraint.kind, value_mm: rule.constraint.kind === "clearance" ? rule.constraint.mm : rule.constraint.minMm,
    priority: rule.priority, enabled: rule.enabled, ...(rule.severity ? { severity: rule.severity } : {}),
    ...Object.fromEntries(rule.scopes.map((scope) => scope.kind === "net" ? ["nets", netNames(scope.netIds)] : scope.kind === "netClass" ? ["classes", scope.netClassIds.map((id) => model.pcb.board.netClasses.find((item) => item.id === id)?.name ?? id)]
      : scope.kind === "layer" ? ["layers", scope.layers] : scope.kind === "pairKind" ? ["between", scope.pairKinds] : ["area_mm", scope.polygonMm.map(({ x, y }) => [x, y])])) });
  return [
    ...changedValues(ruleValues(was.designRules), ruleValues(is.designRules)),
    ...changedValues({ temperature_rise_c: was.designRules.electrical?.tempRiseC }, { temperature_rise_c: is.designRules.electrical?.tempRiseC }),
    ...changedRows("class", was.netClasses, is.netClasses, classValues),
    ...changedRows("pair", was.diffPairs, is.diffPairs, (pair) => ({ p: after.netName(pair.pNetId), n: after.netName(pair.nNetId), gap_mm: pair.gapMm, gap_tolerance_mm: pair.gapTolMm, max_skew_mm: pair.maxSkewMm, max_uncoupled_mm: pair.maxUncoupledMm })),
    ...changedRows("length group", was.lengthMatchGroups, is.lengthMatchGroups, (group) => ({ nets: netNames(group.netIds), target_mm: group.target.kind === "absolute" ? group.target.mm : "longest", tolerance_mm: group.toleranceMm })),
    ...changedValues(was.drcSeverityOverrides ?? {}, is.drcSeverityOverrides ?? {}, "severity ").map((change) => ({ what: change.what, before: change.before ?? "default", after: change.after ?? "default" })),
    ...changedRows("scoped rule", was.drcRules, is.drcRules, (rule) => scopeValues(is.drcRules?.includes(rule) ? after : before)(rule)),
  ];
}

/** Nets that are in another class now. */
export function movedNets(before: BoardModel, after: BoardModel): Fields {
  const moved = new Map<string, string[]>();
  for (const id of Object.keys(after.pcb.netNames)) {
    const [from, to] = [before.netClass(id), after.netClass(id)];
    if (from.id !== to.id) moved.set(`${from.name} → ${to.name}`, [...(moved.get(`${from.name} → ${to.name}`) ?? []), after.netName(id)!]);
  }
  return moved.size ? { moved_nets: Object.fromEntries([...moved].map(([way, names]) => [way, capped(names)])) } : {};
}

/** Facts about the rules after the edit, all read back from the board. */
function ruleReport(before: BoardModel, after: BoardModel): Fields {
  const [was, is] = [before.pcb.board, after.pcb.board];
  const changes = ruleChanges(before, after);
  const weakened = weakenedChecks(was, is);
  const idle = rulesWithoutEffect(before, after);
  return {
    changes: changes.slice(0, MAX_CHANGES), ...(changes.length > MAX_CHANGES ? { changes_left_out: changes.length - MAX_CHANGES } : {}),
    ...movedNets(before, after),
    classes: is.netClasses.slice(0, MAX_CLASS_ROWS).map((item) => classUse(after, item)), ...(is.netClasses.length > MAX_CLASS_ROWS ? { classes_left_out: is.netClasses.length - MAX_CLASS_ROWS } : {}),
    ...(weakened.length ? { weakened_checks: weakened } : {}),
    ...(idle.length ? { rules_without_effect: idle } : {}),
  };
}

/** The nets of a class, and the copper on them that is smaller than the class asks for. */
function classUse(model: BoardModel, item: PcbNetClass): Fields {
  const isIn = (netId: string | null) => netId !== null && model.netClass(netId).id === item.id;
  const nets = Object.keys(model.pcb.netNames).filter(isIn);
  const narrow = model.pcb.traces.filter((trace) => isIn(trace.netId) && below(trace.widthMm, item.traceWidthMm)).length;
  const small = model.pcb.vias.filter((via) => isIn(via.netId) && (below(via.diameterMm, item.viaDiameterMm) || below(via.drillMm, item.viaDrillMm))).length;
  return { class: item.name, ...(item.id === model.pcb.board.netClasses[0]!.id ? { default: true } : {}), track_width_mm: item.traceWidthMm, nets: nets.length, names: capped(nets.map((id) => model.netName(id)!)),
    tracks_narrower: narrow, vias_smaller: small };
}

const FLOORED = new Set([...COPPER_CLEARANCES, "zone_to_copper_mm"].map((name) => `clearances.${name}`));

function rulesWithoutEffect(before: BoardModel, after: BoardModel): string[] {
  const { board, netNames } = after.pcb;
  const clearances = boardClearanceByPairKind(board.designRules);
  const least = Math.min(...ALL_PAIR_KINDS.filter((kind) => !POUR_KINDS.has(kind)).map((kind) => clearances[kind]));
  const floor = board.designRules.minimums.clearanceMm ?? 0;
  const wasStored = ruleValues(before.pcb.board.designRules);
  const resolver = createRuleResolver(board, netNames, { validCopperLayers: after.layers, knownNetIds: new Set(Object.keys(netNames)) });
  return [
    ...Object.entries(ruleValues(board.designRules)).filter(([name, value]) => FLOORED.has(name) && typeof value === "number" && below(value, floor) && wasStored[name] !== value)
      .map(([name, value]) => `${name} ${value}: minimums.clearance_floor_mm is ${floor} mm, and nothing goes below it.`),
    ...board.netClasses.filter((item) => below(item.clearanceMm, least) && before.pcb.board.netClasses.find((old) => old.id === item.id)?.clearanceMm !== item.clearanceMm)
      .map((item) => `class ${item.name} clearance_mm ${item.clearanceMm}: the board clearances ask for ${least} mm or more, and the larger one counts. Lower those to go closer.`),
    ...resolver.problems.map((problem) => `scoped rule ${problem.ruleName}: ${problem.detail}`),
    ...resolver.electricalProblems.map((problem) => `${problem.ruleName}: ${problem.detail}`),
  ];
}
