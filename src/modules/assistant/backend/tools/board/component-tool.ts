import type { AiTool } from "agentkit/core";
import type { LibraryComponentPinInput, LibraryCreateComponentInput, LibraryCreatedComponent } from "../../../../../sdks/library";
import type { McpImages } from "../../agentkit/native-mcp-images";
import { boardTool, libraryOf, success } from "./board-edit";
import { BoardInputError } from "./board-model";
import { FOOTPRINT_HELP, FOOTPRINT_SCHEMA, footprintInput, type FootprintArg } from "./footprint-args";
import { componentPicture, drawnNote, footprintFacts, footprintNotes, MAX_LISTED_PADS, padRow, padsByNumber } from "./footprint-report";
import { LIBRARY_EDIT_PROPERTIES, libraryAction, libraryRefusal } from "./library-action";
import type { RenderToolDeps } from "./render-tool";

interface ComponentArgs {
  name: string; description: string; reference_prefix: string; manufacturer?: string; part_number?: string; datasheet_url?: string; tags?: string[];
  pins: Array<{ number: string; name: string; type: string; side?: LibraryComponentPinInput["side"]; group?: string }>;
  footprint: FootprintArg; dry_run?: boolean;
}

const PIN_TYPES = ["input", "output", "bidirectional", "tri_state", "passive", "power_in", "power_out", "open_collector", "open_emitter", "no_connect"];

export function componentTool(deps: RenderToolDeps): AiTool {
  const text = (description: string) => ({ type: "string" as const, description });
  return boardTool(deps, {
    name: "library_create_component", effect: "write",
    description: "Create (add, define) a new component in the user's library from its datasheet: symbol from the pin list, plus a footprint (land pattern). " +
      `Search with library_search_components first. ${FOOTPRINT_HELP} Every pin needs a pad with its number, also an exposed pad. ` +
      "Compare the returned pin_to_pad table, size, pitch and picture with the datasheet, best with dry_run first: a component is not undone. Correct it with library_edit_component; only the user deletes it. " +
      "Then place it with designer_place_components.",
    properties: {
      name: text("Unique in the library, usually the part number."), description: text("What it is, e.g. \"3.3 V 600 mA LDO, SOT-23-5\"."),
      reference_prefix: { type: "string", maxLength: 4, description: "U, R, C, D, Q, J, L, Y …" },
      manufacturer: { type: "string" }, part_number: text("Manufacturer part number, for the BOM."), datasheet_url: { type: "string" }, tags: { type: "array", maxItems: 20, items: { type: "string" } },
      pins: { type: "array", minItems: 1, maxItems: 1000, items: { type: "object", required: ["number", "name", "type"], additionalProperties: false, properties: {
        number: text("As on the pad: \"1\", \"A1\", \"EP\"."), name: { type: "string" }, type: { type: "string", enum: PIN_TYPES },
        side: { type: "string", enum: ["left", "right", "top", "bottom"], description: "Side of the symbol. Default: inputs left, outputs right." }, group: text("Pins of one group stand together, e.g. \"SPI\"."),
      } } },
      footprint: FOOTPRINT_SCHEMA,
    },
    required: ["name", "description", "reference_prefix", "pins", "footprint"],
    common: LIBRARY_EDIT_PROPERTIES,
    async execute(context, input) {
      const args = input as unknown as ComponentArgs;
      const action = libraryAction(deps, context, "library_create_component", input);
      if ("ok" in action) return action;
      const library = libraryOf(deps.context);
      const done = action.doneFor ? await library.resolveComponentForPlacement(action.doneFor) : null;
      if (done?.footprint.preview) {
        return success(context, `${args.name} was created before; nothing was changed.`, report(args, "already_applied",
          { componentId: done.component.id, symbol: done.symbol.preview, footprint: { name: done.footprint.name, preview: done.footprint.preview } }, deps.images));
      }
      const component = componentInput(args, action.doneFor ?? crypto.randomUUID());
      try {
        const checked = await library.createComponent(component, { dryRun: true });
        if (args.dry_run) return success(context, `Dry run: ${args.name} can be created. Nothing was stored.`, report(args, "dry_run", checked, deps.images));
        action.reserve(component.id);
        context.signal?.throwIfAborted();
        return success(context, `Created ${args.name} in the library.`, report(args, "created", await library.createComponent(component), deps.images));
      } catch (error) {
        return libraryRefusal(context, error, "Nothing was stored.");
      }
    },
  });
}

function componentInput(args: ComponentArgs, id: string): LibraryCreateComponentInput {
  if (!/^[A-Za-z]+$/.test(args.reference_prefix)) throw new BoardInputError(`reference_prefix takes letters only, e.g. "U", not "${args.reference_prefix}".`);
  return { id, name: args.name, description: args.description, referencePrefix: args.reference_prefix.toUpperCase(), manufacturer: args.manufacturer, manufacturerPartNumber: args.part_number,
    datasheetUrl: args.datasheet_url, tags: args.tags, footprint: footprintInput(args.footprint),
    pins: args.pins.map(({ number, name, type, side, group }) => ({ number: number.trim(), name: name.trim() || "~", electricalType: type, ...(side ? { side } : {}), ...(group ? { group } : {}) })) };
}

function report(args: ComponentArgs, status: string, { componentId, symbol, footprint }: LibraryCreatedComponent, images: McpImages): Record<string, unknown> {
  const pads = padsByNumber(footprint.preview.pads);
  const numbers = new Set(args.pins.map((pin) => pin.number.trim()));
  const unused = [...pads.keys()].filter((number) => !numbers.has(number));
  return {
    status, ...(status === "dry_run" ? {} : { componentId }), name: args.name, pins: args.pins.length, footprint: footprintFacts(footprint.preview),
    pin_to_pad: args.pins.slice(0, MAX_LISTED_PADS).map(({ number, name, type }) => ({ pin: number.trim(), name, type, ...padRow(pads.get(number.trim())!) })),
    ...(args.pins.length > MAX_LISTED_PADS ? { more_pins: args.pins.length - MAX_LISTED_PADS } : {}),
    ...(unused.length ? { pads_without_pin: unused.slice(0, MAX_LISTED_PADS) } : {}),
    notes: [
      ...(unused.length ? ["Pads without a pin stay unconnected. Add a pin if the datasheet connects them, e.g. an exposed pad to ground."] : []),
      ...footprintNotes(footprint.preview),
      ...(args.footprint.pads ? [drawnNote(footprint.preview, Boolean(args.footprint.silkscreen))] : []),
      args.footprint.existing
        ? "Checked: every pin has a pad and no pin number is used twice. The footprint was taken as it is in the library. Not checked: the datasheet."
        : "Checked: every pin has a pad, pads of different numbers do not touch, holes and slots are smaller than their pads. Not checked: the datasheet.",
    ],
    ...componentPicture(images, { name: args.name, referencePrefix: args.reference_prefix.toUpperCase(), symbol, footprint: footprint.preview }),
  };
}
