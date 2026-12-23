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

  const rows: CentroidRow[] = [];
  for (const placement of pcb.placements) {
    if (!isSurfaceMount(placement)) continue;
    if (omitted.has(placement.id)) continue;
    const part = partById.get(placement.partId) ?? null;
    const refdes = part?.reference ?? placement.reference;
    const layer: "top" | "bottom" =
      placement.layer === "B.Cu" ? "bottom" : "top";
    rows.push({
      refdes,
      value: part?.value ?? "",
      footprint: placement.footprint.name,
      xMm: placement.positionMm.x,
      yMm: placement.positionMm.y,
      rotationDeg: cplRotationDeg(
        placement,
        part ? readPnpRotation(part.propertiesJson) : null,
      ),
      layer,
    });
  }
  rows.sort((a, b) => a.refdes.localeCompare(b.refdes));

  const lines: string[] = [];
  lines.push("Designator,Val,Package,Mid X,Mid Y,Rotation,Layer");
  for (const r of rows) {
    lines.push(formatRow(r));
  }
  return lines.join(NL) + NL;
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
 * See the file header for the convention. JLCPCB has changed how it reads
 * bottom rotations before, so check an order in its placement preview. A
 * per-part absolute override (`propertiesJson.pnpRotation`, deg) replaces the
 * computed angle.
 */
function cplRotationDeg(
  placement: PcbPlacedPart,
  overrideDeg: number | null,
): number {
  if (overrideDeg !== null) return normalizeAngle(overrideDeg);
  const offset = footprintRotationOffsetDeg(placement.footprint.name);
  return normalizeAngle(
    placement.layer === "B.Cu"
      ? offset - placement.rotationDeg
      : offset + placement.rotationDeg,
  );
}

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
