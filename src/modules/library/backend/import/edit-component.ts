import { and, eq, ne, sql } from "drizzle-orm";
import type { CoreBackendModuleContext } from "../../../../core/contracts/modules/backend-module";
import type { LibraryCheckedFootprint, LibraryEditComponentInput, LibraryEditedComponent, LibraryFootprintInput } from "../../../../sdks/library";
import { addComponentFootprint, getDb, isSystemTag, linkComponentFootprint, updateComponent } from "../queries";
import { componentFootprints, components, footprints } from "../schema";
import { resolveFootprintInput } from "./footprint-input";
import { ImportValidationError } from "./import-validation-error";

/** Everything a caller wants changed in one component, in one transaction. Null when there is no such component. */
export function editComponent(
  ctx: CoreBackendModuleContext,
  componentId: string,
  { addFootprint, defaultFootprint, ...fields }: LibraryEditComponentInput,
  options: { dryRun?: boolean } = {},
): LibraryEditedComponent | null {
  const db = getDb(ctx);
  const existing = db.select().from(components).where(eq(components.id, componentId)).get();
  if (!existing) return null;
  const name = fields.name?.trim();
  const taken = name && db.select({ id: components.id }).from(components).where(and(ne(components.id, componentId), sql`lower(${components.name}) = lower(${name})`)).get();
  if (taken) throw new ImportValidationError(`The library has another component "${name}" (${taken.id}). Choose another name.`);
  const tags = fields.tags && [...fields.tags.filter((tag) => !isSystemTag(tag)), ...(JSON.parse(existing.tagsJson) as string[]).filter(isSystemTag)];

  let edited: LibraryEditedComponent | null = null;
  const dryRun = new Error("dry run");
  try {
    db.transaction(() => {
      const addedFootprint = addFootprint ? add(ctx, componentId, addFootprint) : null;
      const component = updateComponent(ctx, componentId, { ...fields, ...(tags ? { tags } : {}),
        ...(defaultFootprint === undefined ? {} : { defaultFootprintId: ownFootprint(ctx, componentId, defaultFootprint) }) });
      edited = component && { component, addedFootprint };
      if (options.dryRun) throw dryRun;
    });
  } catch (error) {
    if (error !== dryRun) throw error;
  }
  return edited;
}

function add(ctx: CoreBackendModuleContext, componentId: string, input: LibraryFootprintInput): LibraryCheckedFootprint {
  const { request, footprint } = resolveFootprintInput(ctx, input);
  if (ownFootprints(ctx, componentId).some((own) => sameName(own.name, footprint.name))) {
    throw new ImportValidationError(`The component has a footprint "${footprint.name}" already. default_footprint chooses it; a different one needs a name of its own.`);
  }
  if (request.existingFootprintId) {
    linkComponentFootprint(ctx, componentId, request.existingFootprintId);
    return footprint;
  }
  const { source, metadata } = (request.generatedFootprint ?? request.drawnFootprint)!;
  addComponentFootprint(ctx, componentId, { mode: request.generatedFootprint ? "generated" : "drawn", source: { source: source!, metadata: metadata! },
    generator: request.generatedFootprint?.generator, setDefault: false });
  return footprint;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const ownFootprints = (ctx: CoreBackendModuleContext, componentId: string) => getDb(ctx).select({ id: footprints.id, name: footprints.name }).from(componentFootprints)
  .innerJoin(footprints, eq(footprints.id, componentFootprints.footprintId)).where(eq(componentFootprints.componentId, componentId)).all();

function ownFootprint(ctx: CoreBackendModuleContext, componentId: string, wanted: string): string {
  const own = ownFootprints(ctx, componentId);
  const matches = own.filter((item) => item.id === wanted.trim() || sameName(item.name, wanted));
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length > 1) throw new ImportValidationError(`${matches.length} footprints of the component are named "${wanted}". Give the id: ${matches.map((item) => item.id).join(", ")}.`);
  throw new ImportValidationError(`The component has no footprint "${wanted}". It has: ${own.map((item) => item.name).join(", ")}. Add another one first.`);
}
