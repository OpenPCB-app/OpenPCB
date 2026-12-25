import { Plus, Trash2, X } from "lucide-react";
import { type ReactElement, useEffect, useState } from "react";
import type {
  PcbBoardSettings,
  PcbDesignRules,
  PcbLengthMatchGroup,
  PcbNetClass,
} from "../../../../sdks";
import { copperWeightOn } from "../../../../shared/drc/fab-presets";
import { DEFAULT_POUR_TO_COPPER_MM } from "../../../../shared/drc/rule-resolver";
import { useFeatureFlag } from "@/feature-flags";

interface PcbDesignRulesDialogProps {
  open: boolean;
  board: PcbBoardSettings;
  /** netId → display name, for the per-net assignment section. */
  netNames?: Record<string, string>;
  onClose: () => void;
  onSave: (next: {
    designRules: PcbDesignRules;
    netClasses: PcbNetClass[];
    boardThicknessMm: number;
    perNetClassAssignments: Record<string, string>;
    lengthMatchGroups: PcbLengthMatchGroup[];
  }) => Promise<void>;
}

const CLEARANCE_FIELDS: Array<{
  key: keyof PcbDesignRules["clearance"];
  label: string;
  title?: string;
}> = [
  { key: "traceToTraceMm", label: "Trace ↔ trace" },
  { key: "traceToPadMm", label: "Trace ↔ pad" },
  { key: "traceToViaMm", label: "Trace ↔ via" },
  { key: "viaToViaMm", label: "Via ↔ via" },
  { key: "padToPadMm", label: "Pad ↔ pad" },
  { key: "copperToBoardEdgeMm", label: "Copper ↔ edge" },
  {
    key: "pourToCopperMm",
    label: "Pour ↔ copper",
    title:
      "Zone-fill clearance floor against foreign copper. Absent on older boards; the fill kernel's own default is 0.5 mm.",
  },
];

const COPPER_TO_HOLE_TITLE =
  "Copper edge to a non-plated drill wall (free holes and non-plated free-pad drills). " +
  "Leave empty to follow the copper ↔ edge rule, which is what the pour has always applied.";

const MINIMUM_FIELDS: Array<{
  key: keyof PcbDesignRules["minimums"];
  label: string;
  title?: string;
}> = [
  { key: "traceWidthMm", label: "Trace width" },
  { key: "viaDiameterMm", label: "Via diameter" },
  { key: "viaDrillMm", label: "Via drill" },
  { key: "annularRingMm", label: "Annular ring" },
  { key: "drillSizeMm", label: "Drill size" },
  { key: "holeToHoleMm", label: "Hole ↔ hole" },
  {
    key: "clearanceMm",
    label: "Clearance floor",
    title: "No rule or net class may resolve below this.",
  },
];

/**
 * Materialise the optional pour clearance so the field always shows the value
 * the fill kernel actually uses. Absent on pre-S6 boards; saving then writes
 * `DEFAULT_POUR_TO_COPPER_MM` explicitly, which is the constant the kernel has
 * always applied — the board gains a key, not a different pour.
 */
export function seedClearance(
  rules: PcbDesignRules,
): PcbDesignRules["clearance"] {
  return {
    ...rules.clearance,
    pourToCopperMm: rules.clearance.pourToCopperMm ?? DEFAULT_POUR_TO_COPPER_MM,
  };
}

/**
 * The clearance block a save SENDS. `copperToHoleMm` is the one field the
 * dialog can clear, and the store's update parse keeps the stored value for an
 * absent key — only an explicit `null` removes it — so an emptied input has to
 * travel as `null` rather than as a dropped key.
 */
export type ClearanceForSave = Omit<
  PcbDesignRules["clearance"],
  "copperToHoleMm"
> & { copperToHoleMm?: number | null };

/** The copper weights a save sends; `null` clears one, as above. */
export interface CopperForSave {
  copperWeightOz: number | null;
  innerCopperWeightOz: number | null;
}

function seedCopper(rules: PcbDesignRules): CopperForSave {
  return {
    copperWeightOz: rules.electrical?.copperWeightOz ?? null,
    innerCopperWeightOz: rules.electrical?.innerCopperWeightOz ?? null,
  };
}

/**
 * The `designRules` a save sends: the STORED rules with the values this dialog
 * edits replaced, so the rest of `electrical` — and any key added later —
 * survives a round-trip through the form (rule-semantics contract §9).
 */
export function designRulesForSave(
  stored: PcbDesignRules,
  clearance: ClearanceForSave,
  minimums: PcbDesignRules["minimums"],
  copper?: CopperForSave,
): PcbDesignRules {
  return {
    ...stored,
    ...(copper
      ? {
          electrical: {
            ...stored.electrical,
            ...copper,
          } as NonNullable<PcbDesignRules["electrical"]>,
        }
      : {}),
    // `null` is a wire value the store understands (clear the key); the
    // persisted shape it produces still satisfies `PcbDesignRules`.
    clearance: clearance as PcbDesignRules["clearance"],
    minimums,
  };
}

function NumberField({
  label,
  value,
  onChange,
  title,
  min = 0,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  title?: string;
  min?: number;
}): ReactElement {
  return (
    <label
      className="flex items-center justify-between gap-2 text-xs text-text-secondary"
      {...(title ? { title } : {})}
    >
      <span>{label}</span>
      <span className="flex items-center gap-1">
        <input
          type="number"
          step={0.01}
          min={min}
          value={value}
          onChange={(e) => {
            const parsed = Number.parseFloat(e.target.value) || 0;
            if (min !== undefined && parsed < min) return;
            onChange(parsed);
          }}
          className="w-20 rounded-control border border-border-control bg-surface-input px-1.5 py-0.5 text-right font-mono text-xs"
        />
        <span className="text-[10px] text-text-tertiary">mm</span>
      </span>
    </label>
  );
}

/**
 * A class potential as the two boxes show it: one number for a constant
 * voltage, two for the range a varying one covers.
 */
function classVoltage(nc: PcbNetClass): {
  from: number | null;
  to: number | null;
} {
  return {
    from: nc.voltageMinV ?? nc.voltageV ?? null,
    to: nc.voltageMaxV ?? null,
  };
}

function withClassVoltage(
  nc: PcbNetClass,
  from: number | null,
  to: number | null,
): PcbNetClass {
  const { voltageV: _v, voltageMinV: _min, voltageMaxV: _max, ...rest } = nc;
  if (to === null) {
    return from === null ? rest : { ...rest, voltageV: from };
  }
  return {
    ...rest,
    ...(from === null ? {} : { voltageMinV: from }),
    voltageMaxV: to,
  };
}

/** Why a class's current or voltage cannot be used, or `null`. */
function classRatingError(nc: PcbNetClass): string | null {
  if (nc.currentA !== undefined && nc.currentA <= 0) {
    return `${nc.name}: enter a current above 0 A, or leave it empty.`;
  }
  const { from, to } = classVoltage(nc);
  if (to !== null && (from === null || from > to)) {
    return `${nc.name}: enter the lowest voltage first, then the highest.`;
  }
  return null;
}

/**
 * A number that may legitimately be ABSENT. Empty means "nothing stored"; the
 * placeholder, if any, shows the value that applies instead.
 */
function OptionalNumberField({
  label,
  value,
  placeholder,
  onChange,
  title,
  unit = "mm",
  signed = false,
}: {
  label: string;
  value: number | null;
  placeholder?: string;
  onChange: (v: number | null) => void;
  title?: string;
  unit?: string;
  /** Allows values below 0. */
  signed?: boolean;
}): ReactElement {
  return (
    <label
      className="flex items-center justify-between gap-2 text-xs text-text-secondary"
      {...(title ? { title } : {})}
    >
      <span>{label}</span>
      <span className="flex items-center gap-1">
        <input
          type="number"
          step={0.01}
          min={signed ? undefined : 0}
          value={value ?? ""}
          placeholder={placeholder}
          onChange={(e) => {
            const raw = e.target.value.trim();
            const parsed = Number.parseFloat(raw);
            onChange(raw === "" || Number.isNaN(parsed) ? null : parsed);
          }}
          className="w-20 rounded-control border border-border-control bg-surface-input px-1.5 py-0.5 text-right font-mono text-xs"
        />
        <span className="text-[10px] text-text-tertiary">{unit}</span>
      </span>
    </label>
  );
}

export function PcbDesignRulesDialog({
  open,
  board,
  netNames,
  onClose,
  onSave,
}: PcbDesignRulesDialogProps): ReactElement | null {
  const [clearance, setClearance] = useState<ClearanceForSave>(
    seedClearance(board.designRules),
  );
  const [minimums, setMinimums] = useState(board.designRules.minimums);
  const [thickness, setThickness] = useState(board.boardThicknessMm ?? 1.6);
  const [netClasses, setNetClasses] = useState<PcbNetClass[]>(board.netClasses);
  const [copper, setCopper] = useState(seedCopper(board.designRules));
  const [assignments, setAssignments] = useState<Record<string, string>>(
    board.perNetClassAssignments ?? {},
  );
  const [lengthGroups, setLengthGroups] = useState<PcbLengthMatchGroup[]>(
    board.lengthMatchGroups ?? [],
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lengthTuningEnabled = useFeatureFlag("pcb.lengthTuning");

  // Re-seed the form whenever it opens against the live board.
  useEffect(() => {
    if (!open) return;
    setError(null);
    setClearance(seedClearance(board.designRules));
    setMinimums(board.designRules.minimums);
    setThickness(board.boardThicknessMm ?? 1.6);
    setNetClasses(board.netClasses);
    setCopper(seedCopper(board.designRules));
    setAssignments(board.perNetClassAssignments ?? {});
    setLengthGroups(board.lengthMatchGroups ?? []);
  }, [open, board]);

  // An edit supersedes the last save error.
  useEffect(() => {
    setError(null);
  }, [
    clearance,
    minimums,
    thickness,
    netClasses,
    copper,
    assignments,
    lengthGroups,
  ]);

  if (!open) return null;

  const setNetAssignment = (netId: string, classId: string): void => {
    setAssignments((prev) => {
      const next = { ...prev };
      // Empty selection means "auto" (name heuristic) — drop the override.
      if (classId) next[netId] = classId;
      else delete next[netId];
      return next;
    });
  };

  const netEntries = Object.entries(netNames ?? {});

  const save = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    try {
      if (lengthGroups.some((group) => group.name.trim().length === 0)) {
        throw new Error("Length match group name cannot be blank.");
      }
      const ratingError = netClasses.map(classRatingError).find(Boolean);
      if (ratingError) throw new Error(ratingError);
      if (Object.values(copper).some((oz) => oz !== null && oz <= 0)) {
        throw new Error("Enter a copper weight above 0 oz, or leave it empty.");
      }
      await onSave({
        designRules: designRulesForSave(
          board.designRules,
          clearance,
          minimums,
          copper,
        ),
        netClasses,
        boardThicknessMm: thickness,
        perNetClassAssignments: assignments,
        lengthMatchGroups: lengthGroups,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Saving design rules failed");
    } finally {
      setSaving(false);
    }
  };

  const patchGroup = (
    index: number,
    patch: Partial<PcbLengthMatchGroup>,
  ): void => {
    setLengthGroups((arr) =>
      arr.map((g, i) => (i === index ? { ...g, ...patch } : g)),
    );
  };

  const toggleGroupNet = (index: number, netId: string): void => {
    setLengthGroups((arr) =>
      arr.map((g, i) =>
        i === index
          ? {
              ...g,
              netIds: g.netIds.includes(netId)
                ? g.netIds.filter((n) => n !== netId)
                : [...g.netIds, netId],
            }
          : g,
      ),
    );
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[85vh] w-[560px] max-w-[92vw] flex-col overflow-hidden rounded-float border border-border bg-surface-raised shadow-2xl">
        <header className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-text-strong">
            Design rules
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="cursor-pointer rounded-control p-1 text-text-tertiary hover:bg-surface-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="grid min-h-0 flex-1 grid-cols-2 gap-x-6 gap-y-4 overflow-y-auto p-4">
          <section className="space-y-1.5">
            <h3 className="text-xs font-semibold text-text-strong">
              Clearances
            </h3>
            {CLEARANCE_FIELDS.map((f) => (
              <NumberField
                key={f.key}
                label={f.label}
                {...(f.title ? { title: f.title } : {})}
                value={clearance[f.key] ?? 0}
                onChange={(v) => setClearance((c) => ({ ...c, [f.key]: v }))}
              />
            ))}
            <OptionalNumberField
              label="Copper ↔ hole"
              title={COPPER_TO_HOLE_TITLE}
              value={clearance.copperToHoleMm ?? null}
              placeholder={clearance.copperToBoardEdgeMm.toFixed(2)}
              onChange={(v) =>
                setClearance((c) => ({ ...c, copperToHoleMm: v }))
              }
            />
          </section>

          <section className="space-y-1.5">
            <h3 className="text-xs font-semibold text-text-strong">
              Minimums
            </h3>
            {MINIMUM_FIELDS.map((f) => (
              <NumberField
                key={f.key}
                label={f.label}
                {...(f.title ? { title: f.title } : {})}
                value={minimums[f.key] ?? 0}
                onChange={(v) => setMinimums((m) => ({ ...m, [f.key]: v }))}
              />
            ))}
            <NumberField
              label="Board thickness"
              value={thickness}
              onChange={setThickness}
            />
          </section>

          <section className="col-span-2 space-y-2">
            <h3 className="text-xs font-semibold text-text-strong">
              Net classes
            </h3>
            <p className="text-[11px] text-text-tertiary">
              Current and voltage are optional. DRC checks trace width for the
              current and spacing for the voltage only on classes that have
              them. Voltage is measured to ground. For AC enter both peaks, for
              example -325 to 325.
            </p>
            <div className="space-y-1.5">
              {netClasses.map((nc, i) => (
                <div
                  key={nc.id}
                  role="group"
                  aria-label={nc.name}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-control border border-border px-2 py-1.5 text-xs"
                >
                  <span className="w-20 shrink-0 font-medium text-text-strong">
                    {nc.name}
                  </span>
                  <NumberField
                    label="width"
                    value={nc.traceWidthMm}
                    onChange={(v) =>
                      setNetClasses((arr) =>
                        arr.map((x, j) =>
                          j === i ? { ...x, traceWidthMm: v } : x,
                        ),
                      )
                    }
                  />
                  <NumberField
                    label="clearance"
                    value={nc.clearanceMm}
                    onChange={(v) =>
                      setNetClasses((arr) =>
                        arr.map((x, j) =>
                          j === i ? { ...x, clearanceMm: v } : x,
                        ),
                      )
                    }
                  />
                  <span className="basis-full" />
                  <span className="w-20 shrink-0" />
                  <OptionalNumberField
                    label="current"
                    unit="A"
                    value={nc.currentA ?? null}
                    onChange={(v) =>
                      setNetClasses((arr) =>
                        arr.map((x, j) => {
                          if (j !== i) return x;
                          const { currentA: _a, ...rest } = x;
                          return v === null ? rest : { ...rest, currentA: v };
                        }),
                      )
                    }
                  />
                  <OptionalNumberField
                    label="voltage"
                    unit="V"
                    signed
                    value={classVoltage(nc).from}
                    onChange={(v) =>
                      setNetClasses((arr) =>
                        arr.map((x, j) =>
                          j === i
                            ? withClassVoltage(x, v, classVoltage(x).to)
                            : x,
                        ),
                      )
                    }
                  />
                  <OptionalNumberField
                    label="to"
                    unit="V"
                    title="Only for a voltage that changes, such as AC."
                    signed
                    value={classVoltage(nc).to}
                    onChange={(v) =>
                      setNetClasses((arr) =>
                        arr.map((x, j) =>
                          j === i
                            ? withClassVoltage(x, classVoltage(x).from, v)
                            : x,
                        ),
                      )
                    }
                  />
                </div>
              ))}
              <div
                className="flex items-center gap-3 px-2 text-xs"
                title="Used to check trace width for the current. Many four-layer boards have thinner inner copper: look at the stack-up you order."
              >
                <span className="w-20 shrink-0 text-text-secondary">
                  Copper
                </span>
                <OptionalNumberField
                  label="outer"
                  unit="oz"
                  placeholder="1"
                  value={copper.copperWeightOz}
                  onChange={(v) =>
                    setCopper((c) => ({ ...c, copperWeightOz: v }))
                  }
                />
                <OptionalNumberField
                  label="inner"
                  unit="oz"
                  placeholder={String(
                    copperWeightOn("In1.Cu", {
                      fabricator: board.fabricator,
                      designRules: { ...board.designRules, electrical: {} },
                    }).oz,
                  )}
                  value={copper.innerCopperWeightOz}
                  onChange={(v) =>
                    setCopper((c) => ({ ...c, innerCopperWeightOz: v }))
                  }
                />
              </div>
            </div>
          </section>

          {lengthTuningEnabled ? (
            <section className="col-span-2 space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-text-strong">
                  Length match groups
                </h3>
                <button
                  type="button"
                  onClick={() =>
                    setLengthGroups((arr) => [
                      ...arr,
                      {
                        id: crypto.randomUUID(),
                        name: `Group ${arr.length + 1}`,
                        netIds: [],
                        target: { kind: "longest" },
                        toleranceMm: 0.5,
                      },
                    ])
                  }
                  className="flex cursor-pointer items-center gap-1 rounded-control border border-border-control px-1.5 py-0.5 text-[11px] text-text-secondary hover:bg-surface-hover"
                >
                  <Plus className="h-3 w-3" /> Add group
                </button>
              </div>
              <p className="text-[11px] text-text-tertiary">
                Member nets must match the longest member (or an absolute
                length) within tolerance. DRC reports out-of-range nets; the
                Tune tool adds serpentine length.
              </p>
              {lengthGroups.map((group, i) => (
                <div
                  key={group.id}
                  className="space-y-1.5 rounded-control border border-border px-2 py-1.5 text-xs"
                >
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={group.name}
                      aria-label="Group name"
                      onChange={(e) => patchGroup(i, { name: e.target.value })}
                      className="w-32 rounded-control border border-border-control bg-surface-input px-1.5 py-0.5 text-xs"
                    />
                    <select
                      value={group.target.kind}
                      aria-label="Target kind"
                      onChange={(e) =>
                        patchGroup(i, {
                          target:
                            e.target.value === "absolute"
                              ? { kind: "absolute", mm: 10 }
                              : { kind: "longest" },
                        })
                      }
                      className="cursor-pointer rounded-control border border-border-control bg-surface-input px-1.5 py-0.5 text-xs"
                    >
                      <option value="longest">Match longest</option>
                      <option value="absolute">Absolute</option>
                    </select>
                    {group.target.kind === "absolute" ? (
                      <NumberField
                        label="target"
                        value={group.target.mm}
                        onChange={(v) =>
                          patchGroup(i, { target: { kind: "absolute", mm: v } })
                        }
                      />
                    ) : null}
                    <NumberField
                      label="± tol"
                      value={group.toleranceMm}
                      onChange={(v) => patchGroup(i, { toleranceMm: v })}
                    />
                    <button
                      type="button"
                      aria-label={`Remove group ${group.name}`}
                      onClick={() =>
                        setLengthGroups((arr) =>
                          arr.filter((_, j) => j !== i),
                        )
                      }
                      className="ml-auto cursor-pointer rounded-control p-1 text-text-tertiary hover:bg-surface-hover hover:text-status-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  {netEntries.length > 0 ? (
                    <div className="flex max-h-20 flex-wrap gap-1 overflow-y-auto">
                      {netEntries.map(([netId, name]) => {
                        const member = group.netIds.includes(netId);
                        return (
                          <button
                            key={netId}
                            type="button"
                            onClick={() => toggleGroupNet(i, netId)}
                            className={
                              member
                                ? "cursor-pointer rounded-control border border-selection bg-selection-soft px-2 py-0.5 font-mono text-[11px] text-selection"
                                : "cursor-pointer rounded-control border border-border px-2 py-0.5 font-mono text-[11px] text-text-tertiary hover:border-border-control"
                            }
                          >
                            {name}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-[11px] text-text-tertiary">
                      No named nets on this board yet.
                    </p>
                  )}
                </div>
              ))}
            </section>
          ) : null}

          {netEntries.length > 0 ? (
            <section className="col-span-2 space-y-2">
              <h3 className="text-xs font-semibold text-text-strong">
                Net assignments
              </h3>
              <p className="text-[11px] text-text-tertiary">
                Override the auto net-class for a net. New traces &amp; vias on
                the net adopt the assigned class.
              </p>
              <div className="max-h-48 space-y-1 overflow-y-auto pr-1">
                {netEntries.map(([netId, name]) => (
                  <div
                    key={netId}
                    className="flex items-center justify-between gap-3 rounded-control border border-border px-2 py-1 text-xs"
                  >
                    <span className="truncate font-mono text-text-strong">
                      {name}
                    </span>
                    <select
                      value={assignments[netId] ?? ""}
                      onChange={(e) => setNetAssignment(netId, e.target.value)}
                      className="w-32 shrink-0 cursor-pointer rounded-control border border-border-control bg-surface-input px-1.5 py-0.5 text-xs"
                    >
                      <option value="">Auto</option>
                      {netClasses.map((nc) => (
                        <option key={nc.id} value={nc.id}>
                          {nc.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
          {error ? (
            <p role="alert" className="mr-auto text-xs text-status-danger">
              {error}
            </p>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-control border border-border-control px-3 py-1.5 text-xs font-medium text-text hover:bg-surface-hover hover:text-text-strong"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving}
            className="cursor-pointer rounded-control bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save & re-run DRC"}
          </button>
        </footer>
      </div>
    </div>
  );
}
