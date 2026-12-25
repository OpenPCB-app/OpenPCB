import type {
  BomOverride,
  CentroidRow,
  DesignerPcbProjection,
  DesignerPlacedPart,
  DesignerSchematicProjection,
  PartPropertiesJson,
  PcbPlacedPart,
} from "../../../../../sdks/designer/types";
import { collectParts } from "../bom/writer";
import { footprintRotationOffsetDeg } from "./rotation-db";

/**
 * Pick-and-place / centroid (CPL) CSV writer (JLCPCB-compatible columns).
 *
 *   Designator,Val,Package,Mid X,Mid Y,Rotation,Layer
 *
 * - `Mid X` / `Mid Y` are placement centroids in **millimeters**, board-origin
 *   coordinates. OpenPCB's board space is Cartesian Y-up (matches the camera /
 *   fab convention), so no Y-flip or bottom-side X-mirror is applied.
 * - `Rotation` is degrees CCW **as seen when looking at the side the part sits
 *   on**, measured from the part's own zero position, normalized to [0, 360).
 *   Top: `rotationDeg + offset`. Bottom: `offset - rotationDeg`, because
 *   OpenPCB stores a bottom part as "mirror X, then rotate CCW as seen from the
 *   top", and turning the board over reverses the sense of a rotation. `offset`
 *   is the footprint family's (see `rotation-db`); it belongs to the part, so
 *   it is added on both sides. In KiCad's terms (`rotationDeg = theta + 180`
 *   on the back) this is `180 - theta + offset`, the formula of the public
 *   KiCad-to-JLCPCB tools (JLCKicadTools, kicad-jlcpcb-tools).
 *   JLCPCB has changed how it reads bottom rotations before, so check an order
 *   in its placement preview.
 * - `Layer` is `Top` or `Bottom` (title-case, JLCPCB canonical).
 * - Only **surface-mount** parts are emitted; through-hole and DNP parts are
 *   omitted (the assembly machine does not place them), and so is a part with
 *   `propertiesJson.excludeFromPosition` (a test point, a net tie).
 */

const NL = "\r\n";

export function buildPnpCsv(
  pcb: DesignerPcbProjection,
  schematic: DesignerSchematicProjection | null,
  overrides: readonly BomOverride[] = [],
): string {
  return [
    "Designator,Val,Package,Mid X,Mid Y,Rotation,Layer",
    ...centroidRows(pcb, schematic, overrides).map(formatRow),
    "",
  ].join(NL);
}

/** A message names this many parts of one footprint. */
const MAX_NAMED_PARTS = 20;

/**
 * The parts whose angle the rotation table changed, or null when there are
 * none. The table is matched by footprint name, so a wrong or missing match
 * turns the part on the real board and nothing else would show it.
 */
export function rotationCorrectionWarning(
  pcb: DesignerPcbProjection,
  schematic: DesignerSchematicProjection | null,
  overrides: readonly BomOverride[] = [],
): string | null {
  const corrected = centroidRows(pcb, schematic, overrides).filter(
    (row) => row.offsetDeg !== 0,
  );
  if (corrected.length === 0) return null;
  const groups = new Map<string, string[]>();
  for (const { refdes, footprint, offsetDeg } of corrected) {
    const key = `(${footprint}) by ${normalizeAngle(offsetDeg)}°`;
    groups.set(key, [...(groups.get(key) ?? []), refdes]);
  }
  const parts = [...groups].map(([key, refs]) => {
    const more = refs.length - MAX_NAMED_PARTS;
    return `${refs.slice(0, MAX_NAMED_PARTS).join(", ")}${more > 0 ? ` and ${more} more` : ""} ${key}`;
  });
  return (
    `Pick-and-place: ${corrected.length} part(s) were turned from their angle on the board to the zero position JLCPCB uses, chosen by the footprint name (counterclockwise, seen from the side of the part): ${parts.join("; ")}. ` +
    "The angles come from a community table, not from the fabricator. Compare these parts with the fabricator's placement preview, and correct the Rotation column where one is turned."
  );
}

/** A row of the file, with the part of its angle that the rotation table added. */
type CorrectedRow = CentroidRow & { offsetDeg: number };

function centroidRows(
  pcb: DesignerPcbProjection,
  schematic: DesignerSchematicProjection | null,
  overrides: readonly BomOverride[],
): CorrectedRow[] {
  // Paired by partId, like the BOM: the designator is the SCHEMATIC reference,
  // so BOM and CPL name the same part identically even before a renamed
  // placement row has re-synced.
  const partById = new Map<string, DesignerPlacedPart>();
  for (const part of (schematic?.parts ?? []) as DesignerPlacedPart[]) {
    partById.set(part.id, part);
  }

  // Keyed by placement, never by refdes.
  const omitted = new Set(
    collectParts(pcb, schematic, overrides)
      .filter((part) => part.dnp || part.excludeFromPosition)
      .map((part) => part.placementId),
  );

  const rows: CorrectedRow[] = [];
  for (const placement of pcb.placements) {
    if (!isSurfaceMount(placement)) continue;
    if (omitted.has(placement.id)) continue;
    const part = partById.get(placement.partId) ?? null;
    const refdes = part?.reference ?? placement.reference;
    const layer: "top" | "bottom" =
      placement.layer === "B.Cu" ? "bottom" : "top";
    const override = part ? readPnpRotation(part.propertiesJson) : null;
    const offsetDeg =
      override === null
        ? footprintRotationOffsetDeg(placement.footprint.name)
        : 0;
    rows.push({
      refdes,
      value: part?.value ?? "",
      footprint: placement.footprint.name,
      xMm: placement.positionMm.x,
      yMm: placement.positionMm.y,
      rotationDeg: normalizeAngle(
        override ??
          (layer === "bottom"
            ? offsetDeg - placement.rotationDeg
            : offsetDeg + placement.rotationDeg),
      ),
      layer,
      offsetDeg,
    });
  }
  return rows.sort((a, b) => a.refdes.localeCompare(b.refdes));
}

/**
 * Surface-mount iff at least one pad has no plated drill. THT-only parts (every
 * pad drilled) are wave-/hand-soldered, never pick-and-placed, and cause upload
 * warnings if present in the CPL.
 */
function isSurfaceMount(placement: PcbPlacedPart): boolean {
  const pads = placement.footprint.preview?.pads ?? [];
  return pads.some((pad) => !(pad.drillDiameterMm && pad.drillDiameterMm > 0));
}

/**
 * The angle a part asks for itself (`propertiesJson.pnpRotation`, deg, absolute).
 * It replaces the computed one.
 */
function readPnpRotation(props: PartPropertiesJson | null): number | null {
  if (!props) return null;
  const raw = props.pnpRotation;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function formatRow(r: CentroidRow): string {
  return [
    csvField(r.refdes),
    csvField(r.value),
    csvField(r.footprint),
    formatMm(r.xMm),
    formatMm(r.yMm),
    r.rotationDeg.toFixed(2),
    r.layer === "bottom" ? "Bottom" : "Top",
  ].join(",");
}

function formatMm(mm: number): string {
  // 4 decimal places (sub-100-nm precision) is plenty for assembly tools.
  return mm.toFixed(4);
}

function normalizeAngle(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

function csvField(s: string): string {
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
