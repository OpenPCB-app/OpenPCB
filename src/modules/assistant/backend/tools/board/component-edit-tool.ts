import { isDeepStrictEqual } from "node:util";
import type { AiTool } from "agentkit/core";
import type { LibraryEditComponentInput } from "../../../../../sdks/library";
import { boardTool, libraryOf, success } from "./board-edit";
import { BoardInputError } from "./board-model";
import { componentView } from "./component-view-tool";
import { FOOTPRINT_SCHEMA, footprintInput, type FootprintArg } from "./footprint-args";
import { componentPicture, drawnNote, footprintFacts, footprintNotes } from "./footprint-report";
import { LIBRARY_EDIT_PROPERTIES, libraryAction, libraryRefusal } from "./library-action";
import type { RenderToolDeps } from "./render-tool";
import { findComponent } from "./replace-part-tool";

interface EditArgs {
  component: string; name?: string; description?: string; tags?: string[]; manufacturer?: string; part_number?: string; lcsc?: string; supplier?: string; datasheet_url?: string;
  add_footprint?: FootprintArg; default_footprint?: string; dry_run?: boolean;
}

export function componentEditTool(deps: RenderToolDeps): AiTool {
  const text = (description: string) => ({ type: "string" as const, description });
  return boardTool(deps, {
    name: "library_edit_component", effect: "write",
    description: "Change (correct) a component of the user's own library: name, description, tags, BOM fields, add a footprint, choose the default footprint. Only the fields you give are changed; an empty text clears a BOM field. " +
      "add_footprint takes what footprint takes in library_create_component: {existing:name} or {name, pads:[...], body_mm}; it becomes the default only when default_footprint names it. " +
      "Parts that stand in a design already keep their footprint and BOM fields: change them with designer_set_footprint or designer_replace_part. " +
      "It does not change pins or the symbol (create a corrected component under another name), does not take built-in components, and does not delete: only the user can delete a component, in the library. There is no undo; the result has the values before.",
    properties: {
      component: text("Exact name or id."), name: { type: "string" }, description: { type: "string" }, tags: { type: "array", maxItems: 20, items: { type: "string" }, description: "Replaces the list." },
      manufacturer: { type: "string" }, part_number: text("Manufacturer part number, for the BOM."), lcsc: text("LCSC number, e.g. C15127."), supplier: { type: "string" }, datasheet_url: { type: "string" },
      add_footprint: FOOTPRINT_SCHEMA, default_footprint: text("Name or id of a footprint of the component, also of the one added here."),
    },
    required: ["component"],
    common: LIBRARY_EDIT_PROPERTIES,
    async execute(context, input) {
      const args = input as unknown as EditArgs;
      const action = libraryAction(deps, context, "library_edit_component", input);
      if ("ok" in action) return action;
      const library = libraryOf(deps.context);
      const before = (await library.resolveComponentForPlacement(action.doneFor ?? (await findComponent(library, args.component)).id))!;
      const { component } = before;
      if (action.doneFor) return success(context, `This edit of ${component.name} was made before; nothing was changed now.`, { status: "already_applied", ...componentView(before, null) });
      if (component.isBuiltin) throw new BoardInputError(`${component.name} is built in and cannot be changed. Create a component of your own with library_create_component; it can use the same footprint: {existing:"${before.footprint.name}"}.`);
      const edit = editOf(args);
      if (Object.keys(edit).length === 0) throw new BoardInputError("Say what to change: name, description, tags, a BOM field, add_footprint or default_footprint.");
      try {
        const { component: after, addedFootprint: added } = (await library.editComponent(component.id, edit, { dryRun: true }))!;
        const [fieldsBefore, fieldsAfter] = [pick(component, args), pick(after, args)];
        if (!added && after.footprintId === component.footprintId && isDeepStrictEqual(fieldsBefore, fieldsAfter)) {
          return success(context, `Nothing to change: ${component.name} is like this already.`, { status: "unchanged", ...componentView(before, null) });
        }
        if (!args.dry_run) {
          action.reserve(component.id);
          context.signal?.throwIfAborted();
          await library.editComponent(component.id, edit);
        }
        const defaultBefore = before.footprint.name;
        // An added footprint got its id in the dry run, so only its name is known here.
        const defaultNow = after.footprintId === component.footprintId ? defaultBefore : before.footprintVariants.find((item) => item.footprintId === after.footprintId)?.name ?? added!.name;
        const isRemapped = before.footprint.pinMap?.some(({ pinNumber, padNumber }) => pinNumber !== padNumber);
        return success(context, args.dry_run ? `Dry run: ${component.name} can be changed like this. Nothing was stored.` : `Changed ${after.name} in the library.`, {
          status: args.dry_run ? "dry_run" : "changed", componentId: component.id, name: after.name,
          before: fieldsBefore, after: fieldsAfter, default_footprint: defaultNow, ...(defaultNow === defaultBefore ? {} : { default_footprint_before: defaultBefore }),
          ...(added ? { added_footprint: footprintFacts(added.preview) } : {}),
          notes: [
            ...(added ? [`Every pin is on the pad of ${added.name} with its own number.${isRemapped ? ` On ${defaultBefore} it is not: compare both with the datasheet.` : ""}`, ...footprintNotes(added.preview), ...(args.add_footprint!.pads ? [drawnNote(added.preview, Boolean(args.add_footprint!.silkscreen))] : []),
              ...(args.default_footprint ? [] : [`The default is still ${defaultNow}: new parts are placed with it.`])] : []),
            "Parts that stand in a design already did not change.",
          ],
          ...(added ? componentPicture(deps.images, { name: after.name, referencePrefix: before.symbol.referencePrefix ?? undefined, symbol: before.symbol.preview, footprint: added.preview }) : {}),
        });
      } catch (error) {
        return libraryRefusal(context, error, "Nothing was changed.");
      }
    },
  });
}

const FIELDS = { name: "name", description: "description", tags: "tags", manufacturer: "manufacturer", part_number: "manufacturerPartNumber", lcsc: "lcscPartNumber", supplier: "supplier", datasheet_url: "datasheetUrl" } as const;
type Field = keyof typeof FIELDS;
const given = (args: EditArgs) => (Object.keys(FIELDS) as Field[]).filter((field) => args[field] !== undefined);

function editOf(args: EditArgs): LibraryEditComponentInput {
  return { ...Object.fromEntries(given(args).map((field) => [FIELDS[field], args[field]])),
    ...(args.add_footprint ? { addFootprint: footprintInput(args.add_footprint) } : {}), ...(args.default_footprint === undefined ? {} : { defaultFootprint: args.default_footprint }) };
}

/** The fields that were asked for, under the names of the arguments. */
const pick = (component: Partial<Record<(typeof FIELDS)[Field], unknown>>, args: EditArgs) => Object.fromEntries(given(args).map((field) => [field, component[FIELDS[field]] ?? null]));
