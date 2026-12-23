/**
 * Which coordinate frame a stored footprint is in, derived from the row's own
 * data every time it is read (KF1 §5). A stamp is a claim; the relation between
 * the stored KiCad source and the preview is the evidence.
 */
import type {
  FootprintFrameProvenance,
  LibraryFootprintFrameClass,
  LibraryFootprintFrameTrust,
} from "../../../../sdks/library/types";
import {
  authoredFrame,
  isCopperFrameInvariant,
  isQualifiedFootprintFrame,
  parseFootprintFrame,
  rawFrameRelation,
} from "../../../../shared/pcb-geometry/footprint-frame";
import { isFootprintRenderModel } from "../footprint-render-model";

export interface FootprintFrameClassification {
  /** Null when nothing says where the geometry came from. */
  frameClass: LibraryFootprintFrameClass | null;
  trust: LibraryFootprintFrameTrust | null;
  frame: FootprintFrameProvenance | null;
  reason: string;
}

type Data = Record<string, unknown>;

function record(value: unknown): Data {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Data)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

const AUTHORED_FORMATS = new Set(["openpcb-editor", "ipc-7351b"]);
const KICAD_FORMATS = new Set(["kicad_mod", "kicad-mod", "kicad_zip"]);

function hasKicadPads(raw: Data): boolean {
  return (
    Array.isArray(raw.pads) &&
    raw.pads.length > 0 &&
    raw.pads.every((pad) => typeof record(pad).position === "object")
  );
}

function isPlaceholder(provenance: Data): boolean {
  return (
    provenance.sourceFormat === "placeholder" ||
    text(provenance.sourceHash).startsWith("placeholder:")
  );
}

function isAuthored(provenance: Data): boolean {
  const hash = text(provenance.sourceHash);
  return (
    hash.startsWith("drawn:") ||
    hash.startsWith("generated:") ||
    AUTHORED_FORMATS.has(text(provenance.sourceFormat))
  );
}

/** Marked as coming from a KiCad file, whatever its geometry says. */
export function isKicadDerived(data: Data): boolean {
  const provenance = record(data.provenance);
  return (
    provenance.source === "kicad-derived" ||
    KICAD_FORMATS.has(text(provenance.sourceFormat)) ||
    hasKicadPads(record(data.raw))
  );
}

export function classifyFootprintData(data: Data): FootprintFrameClassification {
  const provenance = record(data.provenance);
  const raw = record(data.raw);
  const result = (
    frameClass: LibraryFootprintFrameClass | null,
    reason: string,
    extra: Partial<FootprintFrameClassification> = {},
  ): FootprintFrameClassification => ({
    frameClass,
    trust: null,
    frame: null,
    reason,
    ...extra,
  });

  if (isPlaceholder(provenance)) return result("placeholder", "no geometry");
  const stamp = parseFootprintFrame(provenance.frame);
  if (
    provenance.frame !== undefined &&
    provenance.frame !== null &&
    !isQualifiedFootprintFrame(stamp)
  )
    return result("ambiguous", "unknown frame stamp");

  const kicad = isKicadDerived(data);
  if (!kicad && (stamp?.origin === "authored" || isAuthored(provenance)))
    return result("authored", "drawn or generated in OpenPCB", {
      trust: "markers",
      frame: stamp ?? authoredFrame(text(provenance.sourceFormat) || "openpcb-editor"),
    });
  if (!kicad && !stamp) return result(null, "no provenance");

  const preview = record(data.normalized).preview;
  if (!isFootprintRenderModel(preview))
    return result("placeholder", "no geometry");
  const converted = stamp?.origin === "kicad-converted" ? stamp : null;
  const verified = (reason: string): FootprintFrameClassification =>
    result("kicad-converted", reason, {
      trust: "geometry-verified",
      frame: converted,
    });
  switch (rawFrameRelation(preview, raw.pads, raw.graphics)) {
    case "converted-v1":
      return verified("matches the KiCad source");
    case "verbatim":
      return result("legacy-kicad-ydown", "stored mirrored");
    case "invariant":
      return converted
        ? verified("reads the same in both frames")
        : result("legacy-kicad-ydown", "imported before the frame conversion");
    case "unusable":
      // Without source pads only a pad row on the x axis proves itself: it is
      // its own mirror image.
      if (!isCopperFrameInvariant(preview))
        return result("ambiguous", "no KiCad source to compare with");
      return converted
        ? verified("pads read the same in both frames")
        : result("legacy-kicad-ydown", "imported before the frame conversion");
    default:
      return result("ambiguous", "does not match its KiCad source");
  }
}
