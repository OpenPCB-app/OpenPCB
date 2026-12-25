/**
 * Which way round a PLACED footprint is (KF1 §6). The board keeps its own copy
 * of the geometry, so a library fix does not reach it: this decides whether that
 * copy still has the mirrored KiCad coordinates.
 */
import { eq } from "drizzle-orm";
import type {
  LibraryFootprintPlacementSnapshot,
  PlacedFootprintFrame,
} from "../../../../sdks/library";
import {
  isCopperFrameInvariant,
  isVerifiedFrameClass,
  previewCopperEqual,
  rawFrameRelation,
} from "../../../../shared/pcb-geometry/footprint-frame";
import type { FootprintRenderModel } from "../../../../shared/rendering/types";
import { isFootprintRenderModel } from "../footprint-render-model";
import { classifyFootprintData, isKicadDerived } from "../import/footprint-frame-class";
import type { getDb } from "../queries";
import { footprints } from "../schema";

type LibraryDb = ReturnType<typeof getDb>;
type Data = Record<string, unknown>;

const CORE_FOOTPRINT_PREFIX = "openpcb.core.";
const AUTHORED_HASH = /^(drawn|generated|placeholder):/;
/** Only a KiCad import hashes the source file itself. */
const KICAD_FILE_HASH = /^[0-9a-f]{64}$/;

function withoutPaste(model: FootprintRenderModel): FootprintRenderModel {
  return {
    ...model,
    pads: model.pads.filter((pad) => (pad as { role?: unknown }).role !== "paste"),
  };
}

/**
 * The conversion reads the KiCad text again, so the library's copy may have got
 * back what the old importer lost: a slot, a hole offset, a pad's own angle.
 */
function againstRow(
  preview: FootprintRenderModel,
  row: Data | null,
): PlacedFootprintFrame {
  if (!row || classifyFootprintData(row).frameClass !== "kicad-converted") return "ok";
  const current = (row.normalized as Data).preview as FootprintRenderModel;
  return previewCopperEqual(withoutPaste(preview), withoutPaste(current)) ? "ok" : "changed";
}

/** `loadRow` is only called when the snapshot can't answer by itself. */
export function placedFootprintFrame(
  snapshot: LibraryFootprintPlacementSnapshot,
  loadRow: () => Data | null,
): PlacedFootprintFrame {
  const { preview, frameClass, sourceHash } = snapshot;
  if (!isFootprintRenderModel(preview)) return "ok";
  if (isVerifiedFrameClass(frameClass) || frameClass === "placeholder")
    return "ok";
  if (AUTHORED_HASH.test(sourceHash ?? "")) return "ok";
  const fromCore = snapshot.footprintId.startsWith(CORE_FOOTPRINT_PREFIX);
  if (isCopperFrameInvariant(preview))
    return !fromCore && KICAD_FILE_HASH.test(sourceHash ?? "")
      ? againstRow(preview, loadRow())
      : "ok";
  // Every core pack before the conversion was Y-down, and later ones stamp.
  const legacy = frameClass === "legacy-kicad-ydown" || fromCore;
  if (legacy) return "mirrored";
  const row = loadRow();
  const fromKicad =
    frameClass === "ambiguous" ||
    KICAD_FILE_HASH.test(sourceHash ?? "") ||
    (row !== null && isKicadDerived(row));
  if (!fromKicad) return "ok";
  const raw = (row?.raw ?? null) as Data | null;
  switch (rawFrameRelation(preview, raw?.pads, raw?.graphics)) {
    case "converted-v1":
    case "invariant":
      return againstRow(preview, row);
    case "verbatim":
      return "mirrored";
    default:
      return "unproven";
  }
}

function parseRow(dataJson: string): Data | null {
  try {
    const value = JSON.parse(dataJson) as unknown;
    return typeof value === "object" && value !== null ? (value as Data) : null;
  } catch {
    return null;
  }
}

export function classifyPlacedFootprintFrames(
  db: LibraryDb,
  items: readonly {
    key: string;
    snapshot: LibraryFootprintPlacementSnapshot;
  }[],
): Record<string, PlacedFootprintFrame> {
  const rows = new Map<string, Data | null>();
  const rowFor = (id: string): Data | null => {
    let row = rows.get(id);
    if (row === undefined) {
      const stored = db
        .select({ dataJson: footprints.dataJson })
        .from(footprints)
        .where(eq(footprints.id, id))
        .get();
      row = stored ? parseRow(stored.dataJson) : null;
      rows.set(id, row);
    }
    return row;
  };
  return Object.fromEntries(
    items.map(({ key, snapshot }) => [
      key,
      placedFootprintFrame(snapshot, () => rowFor(snapshot.footprintId)),
    ]),
  );
}
