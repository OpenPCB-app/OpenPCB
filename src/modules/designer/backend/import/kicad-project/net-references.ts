import { and, asc, eq, inArray } from "drizzle-orm";
import type { KicadProjectImportWarning, PcbBoardSettings, PcbPlacedPart } from "../../../../../sdks/designer";
import type { ParsedKicadPcb } from "../../../../library/backend/infrastructure/parsers/kicad/kicad-pcb-parser";
import type { NetReference } from "../../../../../shared/electrical-identity/references";
import type { BoundNet } from "../../net-identity/bind";
import { netReferenceProvenance } from "../../net-identity/reference-key";
import { writeNetIdentityQuarantine, type NetIdentityDb } from "../../net-identity/state-store";
import { isDurableNetIdOf, isLoneNetId } from "../../net-identity/types";
import { parseStoredJson, requireValid } from "../../net-identity/validation";
import { loadPcbFreePadById, readPcbEntityForMigration, updatePcbFreePad } from "../../pcb/pcb-store";
import { pcbEntities } from "../../schema";
import { asRecord } from "../../value-guards";
import type { SchematicInsertResult } from "./insert-schematic";
import { kicadImportWarning } from "./report";

function namedIds(nets: readonly BoundNet[]): Map<string, string[]> {
  const ids = new Map<string, Set<string>>();
  for (const net of nets) {
    // Both markers must agree that this is explicit. Generated display names
    // provide no correspondence to KiCad's independently generated net names.
    if (net.autoNamed || net.nameSource === "auto") continue;
    const matches = ids.get(net.name) ?? new Set<string>();
    matches.add(net.id);
    ids.set(net.name, matches);
  }
  return new Map([...ids].map(([name, matches]) => [name, [...matches].sort()]));
}

/** KiCad net name → the nets that its pads or pins belong to here. */
export type NetsByPads = ReadonlyMap<string, ReadonlySet<string>>;

/** The same for the names in the schematic, which the board may not have yet. */
export function netsByKicadPins(
  nets: readonly BoundNet[],
  schematic: Pick<SchematicInsertResult, "kicadNetByPinId" | "kicadNames">,
): NetsByPads {
  const byName = new Map<string, Set<string>>();
  for (const { id, pinIds } of nets) {
    for (const pinId of pinIds) {
      const name = schematic.kicadNames.get(schematic.kicadNetByPinId.get(pinId) ?? "");
      if (name) byName.set(name, (byName.get(name) ?? new Set()).add(id));
    }
  }
  return byName;
}

/**
 * KiCad's name for a net often doesn't exist here: a local label is "/TX" and an
 * unlabelled net "Net-(D1-A)". The pads on the net identify it without a name.
 */
export function netsByKicadPads(
  pcb: ParsedKicadPcb,
  placements: readonly PcbPlacedPart[],
  partIdByRefdes: ReadonlyMap<string, string>,
  padNetIds: ReadonlyMap<string, string>,
): NetsByPads {
  const placementByPartId = new Map(placements.map((p) => [p.partId, p.id]));
  const nets = new Map<string, Set<string>>();
  for (const footprint of pcb.footprints) {
    const placementId = placementByPartId.get(partIdByRefdes.get(footprint.reference) ?? "");
    if (!placementId) continue;
    for (const pad of footprint.pads) {
      const netId = padNetIds.get(`${placementId}|${pad.number}`);
      if (!pad.netName?.trim() || !netId) continue;
      nets.set(pad.netName, (nets.get(pad.netName) ?? new Set()).add(netId));
    }
  }
  return nets;
}

/**
 * Nets a KiCad name can mean: the net of that exact name, else the net of its
 * pads. A pin that nothing is wired to says the least, so it counts last.
 */
function candidateNets(
  name: string, named: ReadonlyMap<string, readonly string[]>, byPads: NetsByPads,
): string[] {
  const exact = named.get(name) ?? [];
  if (exact.length === 1) return [...exact];
  const pads = [...(byPads.get(name) ?? [])].sort();
  const wired = pads.filter((id) => !isLoneNetId(id));
  const nets = wired.length > 0 ? wired : pads;
  return nets.length === 1 ? nets : [...new Set([...exact, ...nets])].sort();
}

/** No aliases and no case repair are inferred from a name. */
export function resolvePerNetClassAssignments(
  nets: readonly BoundNet[], settings: PcbBoardSettings, byNetName: Record<string, string>,
  warnings: KicadProjectImportWarning[], byPads: NetsByPads = new Map(),
): Record<string, string> {
  const ids = namedIds(nets);
  const classes = new Map(settings.netClasses.map((entry) => [entry.name.toLowerCase(), entry.id]));
  const assignments = new Map<string, string>();
  for (const [netName, className] of Object.entries(byNetName)) {
    const matches = candidateNets(netName, ids, byPads);
    if (matches.length === 0) {
      warnings.push({ code: "kicad_netclass_assignment_unknown_net", severity: "warning",
        message: `Net class '${className}' is assigned to net '${netName}', which this design has no net for; the assignment was skipped.` });
    } else if (matches.length > 1) {
      warnings.push({ code: "kicad_netclass_assignment_ambiguous_net", severity: "warning",
        message: `Net class '${className}' is assigned to net '${netName}', which matches more than one net; the assignment was skipped.` });
    } else {
      const classId = classes.get(className.toLowerCase());
      if (classId) assignments.set(matches[0]!, classId);
      else warnings.push({ code: "kicad_netclass_unknown", severity: "warning",
        message: `Net '${netName}' is assigned to net class '${className}', which was not imported; the assignment was skipped.` });
    }
  }
  return Object.fromEntries(assignments);
}

type CopperKind = "trace" | "via" | "zone";
interface ImportedCopper {
  payloadId: string;
  row: typeof pcbEntities.$inferSelect;
  raw: Record<string, unknown>;
  reference: NetReference;
}

function importedCopper(row: typeof pcbEntities.$inferSelect): ImportedCopper {
  const path = `kicad.${row.kind}.${row.id}`;
  const raw = asRecord(parseStoredJson(row.payloadJson, path));
  requireValid(raw, path, "imported copper payload must be a JSON object");
  requireValid(typeof raw.id === "string" && raw.id.trim().length > 0, `${path}.id`, "must be non-blank");
  requireValid(raw.netId === null || typeof raw.netId === "string" && raw.netId.trim().length > 0,
    `${path}.netId`, "must be null or a non-blank string");
  requireValid(raw.netName === undefined || raw.netName === null || typeof raw.netName === "string",
    `${path}.netName`, "must be a string or null when present");
  const parsed = readPcbEntityForMigration(row.kind, row.payloadJson);
  requireValid(parsed?.entity, path, "imported copper was rejected by its canonical reader");
  const kind = row.kind as CopperKind;
  const site = kind === "trace" ? { kind, traceId: raw.id } : kind === "via" ? { kind, viaId: raw.id } : { kind, zoneId: raw.id };
  return { payloadId: raw.id, row, raw, reference: {
    netId: raw.netId, netName: raw.netName ?? null,
    refClass: kind === "zone" && parsed.kind === "zone" && parsed.entity.enabled === false ? "inert-copper" : "copper", site,
  } };
}

function readImportedCopper(tx: NetIdentityDb, designId: string): ImportedCopper[] {
  const rows = tx.select().from(pcbEntities).where(and(
    eq(pcbEntities.designId, designId), inArray(pcbEntities.kind, ["trace", "via", "zone"]),
  )).orderBy(asc(pcbEntities.kind), asc(pcbEntities.id)).all().map(importedCopper);
  const ids = new Set<string>();
  for (const { payloadId } of rows) {
    requireValid(!ids.has(payloadId), `kicad.copper.${payloadId}`, "duplicate imported payload identity");
    ids.add(payloadId);
  }
  return rows;
}

function quarantineHint(
  tx: NetIdentityDb, designId: string, imported: ImportedCopper, candidates: string[],
  warnings: KicadProjectImportWarning[], timestamp: string,
): void {
  const provenance = netReferenceProvenance(imported.reference);
  requireValid(provenance, "kicad.quarantine", "unresolved hint must have provenance");
  const ambiguous = candidates.length > 1;
  writeNetIdentityQuarantine(tx, { ...provenance, designId,
    reason: ambiguous ? "ambiguous_name" : "unknown_name", candidates, suggestedNetId: null, createdAt: timestamp });
  warnings.push({ code: ambiguous ? "kicad_net_ambiguous" : "kicad_net_unresolved", severity: "warning",
    message: `Imported ${imported.row.kind} '${provenance.refId}' net '${provenance.legacyValue}' ${
      ambiguous ? "matches more than one net" : "has no matching net"
    }; its original hint was retained for review.` });
}

/** Caller owns the import transaction, including immutable quarantine failures. */
export function resolveImportedNetHints(
  tx: NetIdentityDb, designId: string, nets: readonly BoundNet[],
  warnings: KicadProjectImportWarning[], timestamp: string, byPads: NetsByPads = new Map(),
  freePadNets: ReadonlyMap<string, string> = new Map(),
): void {
  const ids = namedIds(nets);
  for (const matches of [...ids.values(), ...byPads.values()]) for (const id of matches) {
    requireValid(isDurableNetIdOf(id, designId) || isLoneNetId(id), "kicad.nets", "named candidate must belong to this design");
  }
  // Validate every fresh row before changing one; malformed source must not be
  // silently omitted by an array reader or interpreted through identity defaults.
  for (const imported of readImportedCopper(tx, designId)) {
    const { row, raw, reference } = imported;
    if (reference.netId !== null || !reference.netName?.trim()) continue;
    const matches = candidateNets(reference.netName, ids, byPads);
    if (matches.length !== 1) {
      quarantineHint(tx, designId, imported, matches, warnings, timestamp);
      continue;
    }
    tx.update(pcbEntities).set({ payloadJson: JSON.stringify({ ...raw, netId: matches[0]! }), updatedAt: timestamp })
      .where(and(eq(pcbEntities.designId, designId), eq(pcbEntities.id, row.id))).run();
  }
  const unmatched = new Set<string>();
  for (const [id, netName] of freePadNets) {
    const matches = candidateNets(netName, ids, byPads);
    const pad = matches.length === 1 ? loadPcbFreePadById(tx, designId, id) : null;
    if (pad) updatePcbFreePad(tx, { ...pad, netId: matches[0]! }, timestamp);
    // KiCad gives every open pad a net of its own.
    else if (!netName.startsWith("unconnected-(")) unmatched.add(netName);
  }
  if (unmatched.size > 0) warnings.push(kicadImportWarning("kicad_free_pad_without_net", { details: { items: [...unmatched].sort() } }));
}
