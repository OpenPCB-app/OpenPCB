import { useEffect, useReducer, useRef } from "react";
import type {
  BomLine,
  BomLineRef,
  BomOverridePatch,
  BomProjection,
} from "../../../../sdks";

const AUTOSAVE_MS = 650;

/** A part's fields as the design holds them. */
export type BomFields = Required<BomOverridePatch>;
type FieldName = keyof BomFields;
/** Fields as typed. The price stays text until it is saved, or "1." would lose its point. */
export type BomEdits = Partial<
  Omit<BomFields, "unitPrice"> & { unitPrice: string }
>;
export type BomSaveState = "idle" | "saving" | "saved" | "error" | "invalid";

interface Draft {
  edits: BomEdits;
  failed: boolean;
}

/** References are renamed and reused; only a placement without a part has nothing better. */
export function bomPartKey(ref: BomLineRef): string {
  return ref.partId ?? `ref:${ref.refdes}`;
}

/** The part's own values: a line shows those of one of its parts. */
export function bomFieldsOf(row: BomLine, ref: BomLineRef): BomFields {
  const own = { ...row, ...ref.differs };
  return {
    manufacturer: own.manufacturer,
    manufacturerPartNumber: own.manufacturerPartNumber,
    lcscPartNumber: own.lcscPartNumber,
    supplier: own.supplier,
    unitPrice: own.unitPrice,
    currency: own.currency,
    dnp: own.dnp,
    assemblySide: own.assemblySide === "mixed" ? null : own.assemblySide,
    notes: own.notes,
  };
}

/**
 * Unsaved BOM fields, kept per part so that they survive a reload, a change of
 * line and a change of selection. Saves run one at a time and carry only what
 * the user changed. What is still unsaved when the view closes is sent then.
 */
export function useBomDrafts(
  save: (ref: BomLineRef, patch: BomOverridePatch) => Promise<void>,
) {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const latestSave = useRef(save);
  latestSave.current = save;
  const parts = useRef(new Map<string, { ref: BomLineRef; stored: BomFields }>());
  const drafts = useRef(new Map<string, Draft>());
  const saved = useRef(new Set<string>());
  const inFlight = useRef<{ key: string; patch: BomOverridePatch } | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const timer = useRef<number | undefined>(undefined);

  function enqueue(work: () => Promise<void>): Promise<void> {
    const done = queue.current.then(work);
    queue.current = done.catch(() => undefined);
    return done;
  }

  function unsaved(key: string): BomOverridePatch | null {
    const stored = parts.current.get(key)?.stored;
    const edits = drafts.current.get(key)?.edits;
    if (!stored || !edits) return null;
    const patch = Object.fromEntries(
      Object.entries(parsed(edits)).filter(
        ([name, value]) =>
          value !== undefined && value !== shown(stored, name as FieldName),
      ),
    ) as BomOverridePatch;
    if (Object.keys(patch).length === 0) return null;
    // A first price is stored with the currency shown next to it.
    if (patch.unitPrice != null && stored.currency === null)
      patch.currency ??= DEFAULT_CURRENCY;
    return patch;
  }

  async function savePart(key: string): Promise<void> {
    const patch = unsaved(key);
    const part = parts.current.get(key);
    const draft = drafts.current.get(key);
    if (!patch || !part || !draft) return;
    inFlight.current = { key, patch };
    draft.failed = false;
    redraw();
    try {
      await latestSave.current(part.ref, patch);
      saved.current.add(key);
    } catch {
      draft.failed = true;
    } finally {
      inFlight.current = null;
      redraw();
    }
  }

  function flush(): void {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    for (const key of drafts.current.keys()) void enqueue(() => savePart(key));
  }

  function schedule(): void {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, AUTOSAVE_MS);
  }

  /**
   * Takes over a new BOM. A field changed elsewhere wins over text that was no
   * edit. In the answer to a save, that is text equal to what was sent.
   */
  function follow(bom: BomProjection, isSaveAnswer: boolean): void {
    const before = parts.current;
    parts.current = new Map(
      bom.rows.flatMap((row) =>
        row.refs.map((ref) => [
          bomPartKey(ref),
          { ref, stored: bomFieldsOf(row, ref) },
        ]),
      ),
    );
    for (const [key, draft] of drafts.current) {
      const now = parts.current.get(key)?.stored;
      const was = before.get(key)?.stored;
      if (!now || !was) {
        drafts.current.delete(key);
        continue;
      }
      const sent =
        inFlight.current?.key === key ? inFlight.current.patch : undefined;
      const typed = parsed(draft.edits);
      for (const name of Object.keys(draft.edits) as FieldName[]) {
        const saving = sent !== undefined && name in sent;
        // Whether a field on its way was stored, only its own answer tells.
        if (saving && !isSaveAnswer) continue;
        const base = saving ? sent[name] : shown(was, name);
        if (typed[name] === base && shown(now, name) !== base)
          delete draft.edits[name];
      }
      if (unsaved(key) && timer.current === undefined) schedule();
    }
  }

  function edit<K extends keyof BomEdits>(
    ref: BomLineRef,
    name: K,
    value: BomEdits[K],
  ): void {
    const key = bomPartKey(ref);
    const draft = drafts.current.get(key) ?? { edits: {}, failed: false };
    draft.edits = { ...draft.edits, [name]: value };
    draft.failed = false;
    drafts.current.set(key, draft);
    schedule();
    redraw();
  }

  const closing = useRef(flush);
  closing.current = flush;
  useEffect(() => () => closing.current(), []);

  return {
    edit,
    follow,
    /** Runs other BOM writes in the same queue, after the unsaved fields. */
    afterSaves(work: () => Promise<void>): Promise<void> {
      flush();
      return enqueue(work);
    },
    editsOf: (ref: BomLineRef): BomEdits =>
      drafts.current.get(bomPartKey(ref))?.edits ?? {},
    stateOf(ref: BomLineRef): BomSaveState {
      const key = bomPartKey(ref);
      const draft = drafts.current.get(key);
      if (draft && parsed(draft.edits).unitPrice === undefined && "unitPrice" in draft.edits)
        return "invalid";
      if (inFlight.current?.key === key) return "saving";
      if (unsaved(key)) return draft?.failed ? "error" : "saving";
      return saved.current.has(key) ? "saved" : "idle";
    },
    /** References whose last save was refused. */
    failedRefs: (): string[] =>
      [...drafts.current].flatMap(([key, draft]) => {
        const refdes = parts.current.get(key)?.ref.refdes;
        return draft.failed && refdes && unsaved(key) ? [refdes] : [];
      }),
  };
}

export const DEFAULT_CURRENCY = "USD";

/** The stored value as the field shows it. */
function shown(stored: BomFields, name: FieldName): BomFields[FieldName] {
  return stored[name] ?? (name === "currency" ? DEFAULT_CURRENCY : null);
}

/** Typed fields as the backend stores them; `undefined` for a price that is not one. */
function parsed(edits: BomEdits): Partial<Record<FieldName, unknown>> {
  return Object.fromEntries(
    Object.entries(edits).map(([name, value]) => {
      if (typeof value !== "string") return [name, value];
      const text = value.trim();
      if (name === "currency") return [name, text.toUpperCase() || null];
      if (name !== "unitPrice" || !text) return [name, text || null];
      const price = Number(text);
      return [name, Number.isFinite(price) && price >= 0 ? price : undefined];
    }),
  );
}
