/**
 * A component from facts of its datasheet, without the wizard: the symbol is
 * drawn from the pin list, the rest is the wizard's own commit.
 */
import { sql } from "drizzle-orm";
import type { CoreBackendModuleContext } from "../../../../core/contracts/modules/backend-module";
import { drawnSymbolModel } from "../../../../shared/rendering/drawn-symbol-model";
import type { LibraryCreateComponentInput, LibraryCreatedComponent } from "../../../../sdks/library";
import { getDb, isSystemTag } from "../queries";
import { components } from "../schema";
import { boxSymbol } from "./box-symbol";
import { commitDrawnImport } from "./commit-drawn";
import { resolveFootprintInput } from "./footprint-input";
import { ImportValidationError } from "./import-validation-error";

export function createComponent(
  ctx: CoreBackendModuleContext,
  input: LibraryCreateComponentInput,
  options: { dryRun?: boolean } = {},
): LibraryCreatedComponent {
  const name = input.name.trim();
  const taken = getDb(ctx).select({ id: components.id }).from(components).where(sql`lower(${components.name}) = lower(${name})`).get();
  if (taken) throw new ImportValidationError(`The library has a component "${name}" already (${taken.id}). Use that one, or give this one another name.`);
  assertDatasheetUrl(input.datasheetUrl);
  const { request, footprint } = resolveFootprintInput(ctx, input.footprint);
  const symbol = boxSymbol(name, input.referencePrefix, input.pins);
  const { componentId } = commitDrawnImport(ctx, {
    ...request,
    drawnSymbol: { source: symbol, referencePrefix: input.referencePrefix },
    component: { name, description: input.description, tags: input.tags?.filter((tag) => !isSystemTag(tag)), manufacturer: input.manufacturer,
      manufacturerPartNumber: input.manufacturerPartNumber, datasheetUrl: input.datasheetUrl },
  }, { componentId: input.id, dryRun: options.dryRun });
  return { componentId, symbol: drawnSymbolModel(symbol), footprint };
}

/** The library shows it as a link. */
export function assertDatasheetUrl(url: string | null | undefined): void {
  if (url?.trim() && !/^https?:\/\/\S+$/i.test(url.trim())) {
    throw new ImportValidationError(`The datasheet URL must start with http:// or https://, not "${url}".`);
  }
}
