/**
 * Ingest project-embedded symbols + footprints into the OpenPCB library.
 *
 * KiCad's `.kicad_sch` embeds full symbol definitions in `(lib_symbols ...)`,
 * and `.kicad_pcb` embeds full footprint definitions inline in each
 * `(footprint ...)` block. We synthesize per-component virtual `.kicad_sym`
 * and `.kicad_mod` payloads from those embedded blocks and feed them through
 * the existing library `commitKicadImport` pipeline.
 *
 * Pairing strategy:
 *   - `linkFootprints` has put every board footprint under the reference
 *     designator of its schematic part. A part without one is imported as a
 *     symbol with the library's placeholder footprint.
 *   - A board block is a placed instance: it is un-rotated and un-flipped to
 *     its library form first. Two instances of one lib_id can still differ
 *     (an edited pad), so the cache key includes the footprint's content.
 *   - Each distinct (symbol content, footprint content) is committed once: two
 *     sheets can hold different versions of the symbol of one lib_id. Reuse of an
 *     existing library row is `commitKicadImport`'s, by content hash; a lib_id
 *     alone never proves that a stored footprint is the one on this board.
 */

import type { CoreBackendModuleContext } from "../../../../../core/contracts/modules/backend-module";
import { commitKicadImport } from "../../../../library/backend/import/commit-kicad";
import { readPreviewFrame } from "../../../../library/backend/import/frame-qualification";
import { type SExpr, findNodes, parseSexpr } from "@openpcb/kicad-parsers";
import { footprintContentKey } from "../../../../../shared/kicad-frame/footprint-content-key";
import { parseImportBundle } from "../../../../library/backend/import/inspect-kicad";
import type {
  ParsedKicadPcb,
  ParsedKicadPcbFootprint,
} from "../../../../library/backend/infrastructure/parsers/kicad/kicad-pcb-parser";
import { footprintSide } from "./insert-pcb";
import { type KicadBoardFrame, selectBoardFrame } from "./kicad-frame";
import type { KicadComponent } from "./sheet-instances";

export interface IngestionLogEntry {
  symbolLibId: string;
  /** Null for a part that has no footprint on the board. */
  footprintLibId: string | null;
  componentId: string;
  reused: boolean;
  refdeses: string[];
  /** What the library form leaves out of the KiCad footprint, one sentence each. */
  footprintLosses: string[];
}

export interface IngestionResult {
  /** componentId keyed by refdes (the practical lookup the schematic insert uses). */
  componentByRefdes: Map<string, string>;
  /** Full ledger of ingestions for the import report. */
  entries: IngestionLogEntry[];
  /** Refdeses that could not be resolved at all. */
  unresolved: Array<{ refdes: string; reason: string }>;
  /** Imported as a symbol only; the reason is null when the board has none. */
  withoutFootprint: Array<{ refdes: string; reason: string | null }>;
  /** lib_ids whose placed instances differ, so more than one footprint was added. */
  variantFootprintLibIds: string[];
}

export interface IngestionPlanInput {
  components: readonly KicadComponent[];
  pcb: ParsedKicadPcb;
  /** Every `(footprint …)` node in file order (`readBoardFootprintNodes`). */
  footprintNodes: readonly SExpr[][];
  frame: KicadBoardFrame;
}

/**
 * The frame the whole import uses. It follows the stamp the library intake puts
 * on a footprint it really converted, so a board can never be placed in one
 * frame and its footprints in the other.
 */
export function selectImportFrame(): KicadBoardFrame {
  const bundle = parseImportBundle({
    symbolLibrary: {
      fileName: "probe.kicad_sym",
      content:
        '(kicad_symbol_lib (symbol "P" (symbol "P_1_1" (pin passive line (at 0 0 0) (length 1) (name "1") (number "1")))))',
    },
    footprints: [
      {
        fileName: "probe.kicad_mod",
        content:
          '(footprint "P" (layer "F.Cu") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu")))',
      },
    ],
  });
  return selectBoardFrame(
    readPreviewFrame(bundle.normalizedFootprints[0]?.preview),
  );
}

export function ingestProjectComponents(
  ctx: CoreBackendModuleContext,
  input: IngestionPlanInput,
): IngestionResult {
  const result: IngestionResult = {
    componentByRefdes: new Map(),
    entries: [],
    unresolved: [],
    withoutFootprint: [],
    variantFootprintLibIds: [],
  };
  const entryByPair = new Map<string, IngestionLogEntry>();
  const contentKeysByLibId = new Map<string, Set<string>>();
  const footprintByRefdes = new Map<string, ParsedKicadPcbFootprint>();
  for (const fp of input.pcb.footprints) {
    if (!footprintByRefdes.has(fp.reference))
      footprintByRefdes.set(fp.reference, fp);
  }

  const ingest = (
    libId: string,
    symbolNode: SExpr[],
    footprint: { libId: string; node: SExpr[] } | null,
  ): IngestionLogEntry => {
    // The first two entries are the tag and the lib_id.
    const contentKey = footprint
      ? footprintContentKey(footprint.node.slice(2))
      : "";
    const symbolContent = serializeKicadSexpr(symbolNode);
    const pairKey = `${symbolContent}::${footprint?.libId}::${contentKey}`;
    const known = entryByPair.get(pairKey);
    if (known) return known;
    const entry: IngestionLogEntry = {
      symbolLibId: libId,
      footprintLibId: footprint?.libId ?? null,
      ...ingestSinglePair(ctx, {
        symbolLibId: libId,
        symbolContent,
        footprint,
      }),
      refdeses: [],
    };
    entryByPair.set(pairKey, entry);
    result.entries.push(entry);
    if (footprint) {
      const keys = contentKeysByLibId.get(footprint.libId) ?? new Set();
      contentKeysByLibId.set(footprint.libId, keys.add(contentKey));
    }
    return entry;
  };
  const reasonOf = (error: unknown) =>
    error instanceof Error ? error.message : String(error);

  for (const { reference, symbolNode, units } of input.components) {
    const { libId } = units[0]!.symbol;
    if (!symbolNode) {
      result.unresolved.push({
        refdes: reference,
        reason: `Schematic lib_symbols missing definition for '${libId}'.`,
      });
      continue;
    }
    const placed = footprintByRefdes.get(reference);
    const placedNode = placed && input.footprintNodes[placed.sourceIndex];
    const node = placedNode
      ? input.frame.footprintToLibraryForm(placedNode, footprintSide(placed), {
          copperLayerCount: input.pcb.copperLayerCount,
        })
      : null;
    let entry: IngestionLogEntry | null = null;
    let reason = placed
      ? `PCB has no usable footprint block for lib_id '${placed.libId}'.`
      : null;
    if (placed && node) {
      try {
        entry = ingest(libId, symbolNode, { libId: placed.libId, node });
      } catch (error) {
        reason = `Ingestion failed for ${libId} / ${placed.libId}: ${reasonOf(error)}`;
      }
    }
    // The circuit needs the part, whatever is wrong with its footprint.
    if (!entry) {
      try {
        entry = ingest(libId, symbolNode, null);
        result.withoutFootprint.push({ refdes: reference, reason });
      } catch (error) {
        result.unresolved.push({
          refdes: reference,
          reason: `Ingestion failed for ${libId}: ${reasonOf(error)}`,
        });
        continue;
      }
    }
    entry.refdeses.push(reference);
    result.componentByRefdes.set(reference, entry.componentId);
  }

  result.variantFootprintLibIds = [...contentKeysByLibId]
    .filter(([, keys]) => keys.size > 1)
    .map(([libId]) => libId);
  return result;
}

interface IngestSinglePairInput {
  symbolLibId: string;
  symbolContent: string;
  footprint: { libId: string; node: SExpr[] } | null;
}

function ingestSinglePair(
  ctx: CoreBackendModuleContext,
  input: IngestSinglePairInput,
): Pick<IngestionLogEntry, "componentId" | "reused" | "footprintLosses"> {
  const symbolLibrary = {
    fileName: sanitizeFileName(input.symbolLibId) + ".kicad_sym",
    content: input.symbolContent,
  };
  const footprints = input.footprint
    ? [
        {
          fileName: sanitizeFileName(input.footprint.libId) + ".kicad_mod",
          content: synthesizeFootprintContent(input.footprint.node),
        },
      ]
    : [];

  // Parse the synthetic bundle to obtain the deterministic IDs that
  // commitKicadImport uses for selection.
  const bundle = parseImportBundle({ symbolLibrary, footprints });
  const symbol = bundle.normalizedSymbols[0];
  const footprint = bundle.normalizedFootprints[0];
  if (!symbol || (input.footprint && !footprint)) {
    throw new Error(
      "Synthesized import bundle produced no symbol or footprint",
    );
  }

  const result = commitKicadImport(
    ctx,
    {
      symbolLibrary,
      footprints,
      selection: {
        symbolId: symbol.id,
        footprintId: footprint?.id ?? "",
      },
      component: {
        name: symbol.name,
        description: `Imported from KiCad project (${input.symbolLibId})`,
        tags: [
          "imported-from-kicad",
          // Marker tags the inspect report uses to say which parts look known.
          `kicad-lib-id:${input.symbolLibId}`,
          ...(input.footprint
            ? [`kicad-footprint-id:${input.footprint.libId}`]
            : []),
        ],
      },
    },
    { allowPinless: true },
  );
  return {
    componentId: result.componentId,
    reused: result.reused,
    footprintLosses:
      footprint?.warnings.map((warning) => warning.message) ?? [],
  };
}

function sanitizeFileName(libId: string): string {
  return libId.replace(/[^a-zA-Z0-9_-]+/g, "_");
}

/** KiCad's library placeholder for a not-yet-instantiated designator. */
const REFERENCE_PLACEHOLDER = "REF**";

/**
 * Serialize a *board* `(footprint …)` block as a *library* `.kicad_mod`.
 *
 * The node we synthesize from is a board instance, so its Reference carries
 * that instance's literal designator (e.g. "R6"). Stored verbatim it becomes
 * the shared library footprint's reference text for every consumer — library
 * tiles, the footprint editor, the import wizard — so all seven resistors read
 * "R6". Real KiCad library footprints ship the `REF**` placeholder instead,
 * which every downstream renderer already resolves per placement via
 * `placeholderSubstitutions`. Normalize to that here.
 *
 * This fixes newly imported projects only; the placement-level rebind in
 * `designer/frontend/lib/footprint-labels.ts` stays the render authority and
 * still repairs boards imported before this normalization existed.
 */
export function synthesizeFootprintContent(footprintNode: SExpr[]): string {
  return serializeKicadSexpr(withPlaceholderReference(footprintNode));
}

/**
 * The parser reads an unquoted number-like atom as a number, so a pad called
 * "01" or "1E1" must stay quoted or it comes back as "1" or "10".
 */
function serializeKicadSexpr(expr: SExpr): string {
  if (Array.isArray(expr)) return `(${expr.map(serializeKicadSexpr).join(" ")})`;
  if (typeof expr === "number") return String(expr);
  const numberLike = !Number.isNaN(Number(expr)) && String(Number(expr)) !== expr;
  return numberLike || /[\s()"\\]/.test(expr)
    ? `"${expr.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
    : expr;
}

/** Copy `node` with every reference-designator child rewritten to `REF**`. */
function withPlaceholderReference(node: SExpr[]): SExpr[] {
  let changed = false;
  const next = node.map((child) => {
    if (!Array.isArray(child)) return child;
    const rewritten = withPlaceholderReferenceText(child);
    if (rewritten !== child) changed = true;
    return rewritten;
  });
  return changed ? next : node;
}

/**
 * Rewrite the text value of a reference-designator node, covering both KiCad
 * spellings — value sits at index 2 in each:
 *   KiCad 8+ : `(property "Reference" "R6" (at …) (layer …) (effects …))`
 *   legacy   : `(fp_text reference "R6" (at …) (layer …) (effects …))`
 * Position / layer / uuid / effects are preserved verbatim; only the literal
 * changes. Returns the input untouched when it is not a reference node.
 */
function withPlaceholderReferenceText(node: SExpr[]): SExpr[] {
  const isProperty = node[0] === "property" && node[1] === "Reference";
  const isFpText = node[0] === "fp_text" && node[1] === "reference";
  if (!isProperty && !isFpText) return node;
  if (typeof node[2] !== "string" || node[2] === REFERENCE_PLACEHOLDER) {
    return node;
  }
  const next = [...node];
  next[2] = REFERENCE_PLACEHOLDER;
  return next;
}

/** Every `(footprint …)` node of the board in file order (`sourceIndex` order). */
export function readBoardFootprintNodes(pcbSource: string): SExpr[][] {
  return findNodes(parseSexpr(pcbSource), "footprint");
}
