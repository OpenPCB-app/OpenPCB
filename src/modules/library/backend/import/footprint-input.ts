import type { CoreBackendModuleContext } from "../../../../core/contracts/modules/backend-module";
import { buildFootprintRenderModel } from "../../../../shared/rendering/footprint-preview-builder";
import { ALL_FAMILIES } from "../../../../shared/rendering/ipc7351b";
import type { FootprintRenderSource } from "../../../../shared/rendering/types";
import type { LibraryCheckedFootprint, LibraryFootprintInput } from "../../../../sdks/library";
import { ipcFamilyAvailability } from "../../shared/generator-qualification";
import type { CommitDrawnRequest } from "./commit-drawn";
import { drawnMarkings } from "./drawn-markings";
import { generatedGeometryDefects } from "./generated-geometry";
import { ImportValidationError } from "./import-validation-error";
import type { CanonicalFootprintPad } from "./kicad-footprint-canonical";
import { resolveGeneratedFootprint } from "./resolve-generated-footprint";
import { assertNewFootprintName, findReusableFootprint } from "./reusable-footprint";
import { UnqualifiedGeneratorError } from "./unqualified-generator-error";
import { validateDrawnPads } from "./validate-pads";

type PadsInput = Extract<LibraryFootprintInput, { kind: "pads" }>;
type FootprintRequest = Pick<CommitDrawnRequest, "footprintMode" | "existingFootprintId" | "generatedFootprint" | "drawnFootprint">;

const MAX_NAMED_OVERLAPS = 5;

/** A footprint as a caller describes it, checked: what to commit, and what it looks like. */
export function resolveFootprintInput(ctx: CoreBackendModuleContext, input: LibraryFootprintInput): { request: FootprintRequest; footprint: LibraryCheckedFootprint } {
  switch (input.kind) {
    case "existing": {
      const { id, name, preview } = findReusableFootprint(ctx, input.footprint);
      return { request: { footprintMode: "existing", existingFootprintId: id }, footprint: { name, preview } };
    }
    case "ipc7351b": {
      const generator = checkedPreset(input);
      const { source, metadata } = resolveGeneratedFootprint({ generator });
      return { request: { footprintMode: "generated", generatedFootprint: { generator, source, metadata } }, footprint: { name: metadata.name, preview: buildFootprintRenderModel(source) } };
    }
    case "pads": {
      const source = padSource(input);
      const preview = buildFootprintRenderModel(source);
      assertNewFootprintName(ctx, source.name, preview);
      const mountType = source.pads.every((pad) => pad.drillDiameterMm) ? "through_hole" : "smd";
      return { request: { footprintMode: "drawn", drawnFootprint: { source, metadata: { name: source.name, mountType, packageCode: { imperial: null, metric: null }, tags: [] } } },
        footprint: { name: source.name, preview } };
    }
  }
}

/** The generator only says that a preset is unknown; this says what there is. */
function checkedPreset(preset: Extract<LibraryFootprintInput, { kind: "ipc7351b" }>): typeof preset {
  const family = ALL_FAMILIES.find((item) => item.id === preset.family);
  if (!family) throw new ImportValidationError(`There is no package family "${preset.family}". There is: ${ALL_FAMILIES.map((item) => item.id).join(", ")}.`);
  const availability = ipcFamilyAvailability(family.id);
  if (!availability.available) throw new UnqualifiedGeneratorError(availability.reason);
  if (!family.sizes.some((size) => size.label === preset.size)) {
    throw new ImportValidationError(`${family.label} has no size "${preset.size}". There is: ${family.sizes.map((size) => size.label).join(", ")}.`);
  }
  return preset;
}

function padSource(input: PadsInput): FootprintRenderSource {
  const name = input.name.trim();
  if (!name) throw new ImportValidationError("The footprint needs a name.");
  const pads = [...input.pads.map(numberedPad), ...(input.holes ?? []).map(bareHole)];
  validateDrawnPads(pads);
  const uneven = pads.find((pad) => pad.shape === "circle" && pad.widthMm !== pad.heightMm);
  if (uneven) throw new ImportValidationError(`Pad ${uneven.number} is a circle, but its size is ${uneven.widthMm} x ${uneven.heightMm} mm. Give one diameter for both, or make it an oval.`);
  assertPadsApart(pads);
  return { name, warnings: [], pads, ...drawnMarkings({ pads, bodyMm: input.bodyMm, silkscreen: input.silkscreen }) };
}

/** Pads of one number may touch, or stand apart as the shell legs of a connector do, but their drills may not run into each other. */
function assertPadsApart(pads: readonly CanonicalFootprintPad[]): void {
  const byId = new Map(pads.map((pad) => [pad.id, pad]));
  const isShared = (number: string) => pads.filter((pad) => pad.number === number).length > 1;
  const label = ({ number, centerMm: { x, y } }: CanonicalFootprintPad) => (number ? `pad ${number}${isShared(number) ? ` at [${x}, ${y}]` : ""}` : `the hole at [${x}, ${y}]`);
  let canBeJoined = false;
  const overlaps = new Set<string>();
  // By id, because the check passes over pads that share a number.
  for (const { kind, padIds } of generatedGeometryDefects(pads.map((pad) => ({ ...pad, number: pad.id })))) {
    const [a, b] = padIds.map((id) => byId.get(id)!) as [CanonicalFootprintPad, CanonicalFootprintPad];
    const isOnePin = a.number !== "" && a.number === b.number;
    if (isOnePin && kind !== "drill-overlap") continue;
    canBeJoined ||= !isOnePin && Boolean(a.number && b.number);
    overlaps.add(`${isOnePin ? "the drills of " : ""}${label(a)} and ${label(b)} overlap`);
  }
  if (overlaps.size === 0) return;
  const more = overlaps.size - MAX_NAMED_OVERLAPS;
  throw new ImportValidationError(`These pads cannot be made: ${[...overlaps].slice(0, MAX_NAMED_OVERLAPS).join("; ")}${more > 0 ? `; and ${more} more` : ""}.${canBeJoined ? " Where the datasheet joins two pads, give both one number and make them one pin." : ""}`);
}

function numberedPad(pad: PadsInput["pads"][number], index: number): CanonicalFootprintPad {
  const slot = pad.drillSlotMm;
  const drillDiameterMm = slot ? Math.min(slot.widthMm, slot.heightMm) : pad.drillDiameterMm;
  return { id: `pad-${index + 1}`, number: pad.number.trim(), shape: pad.shape, centerMm: pad.centerMm, widthMm: pad.widthMm, heightMm: pad.heightMm, rotationDeg: pad.rotationDeg ?? 0,
    layer: drillDiameterMm ? "*.Cu" : "F.Cu", ...(drillDiameterMm ? { drillDiameterMm } : {}), ...(slot ? { drillSlotMm: slot } : {}) };
}

/** As a non-plated hole comes out of a KiCad footprint: a pad without a number that is all hole. */
function bareHole({ centerMm, widthMm, heightMm, rotationDeg }: NonNullable<PadsInput["holes"]>[number], index: number): CanonicalFootprintPad {
  const isSlot = widthMm !== heightMm;
  return { id: `hole-${index + 1}`, number: "", shape: isSlot ? "oval" : "circle", centerMm, widthMm, heightMm, rotationDeg: rotationDeg ?? 0, layer: "*.Cu", plated: false,
    drillDiameterMm: Math.min(widthMm, heightMm), ...(isSlot ? { drillSlotMm: { widthMm, heightMm } } : {}) };
}
