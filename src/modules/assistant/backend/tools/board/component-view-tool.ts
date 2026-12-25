import type { AiTool } from "agentkit/core";
import type { LibraryComponentPlacementDetail, LibrarySDK } from "../../../../../sdks/library";
import type { FootprintRenderSourcePad } from "../../../../../shared/rendering/types";
import type { McpImages } from "../../agentkit/native-mcp-images";
import { boardTool, libraryOf, success } from "./board-edit";
import { BoardInputError } from "./board-model";
import { componentPicture, footprintFacts, footprintNotes, MAX_LISTED_PADS, padRow, padsByNumber } from "./footprint-report";
import type { RenderToolDeps } from "./render-tool";
import { findComponent } from "./replace-part-tool";

const DEFAULT_FOUND = 20;
const MAX_FOUND = 100;

export function componentViewTool(deps: RenderToolDeps): AiTool {
  return boardTool(deps, {
    name: "library_view_component", effect: "read",
    description: "Look at one component of the library, or at one footprint by itself: a picture of symbol and footprint side by side, which pin is on which pad and where, size and pitch, all footprints of the component, and its BOM fields. " +
      "Give component, or footprint, or both to see another footprint of the component than its default. Use it to compare a part with its datasheet before it is placed. Find names with library_search_components and library_search_footprints.",
    properties: {
      component: { type: "string", description: "Exact name or id." },
      footprint: { type: "string", description: "Exact name or id." },
      picture: { type: "boolean", description: "Default true." },
    },
    common: {},
    async execute(context, args) {
      const { component: wanted, footprint, picture = true } = args as { component?: string; footprint?: string; picture?: boolean };
      const library = libraryOf(deps.context);
      const images = picture ? deps.images : null;
      if (wanted) {
        const detail = await componentDetail(library, wanted, footprint);
        return success(context, `${detail.component.name}: ${detail.symbol.pins.length} pins, footprint ${detail.footprint.name}.`, componentView(detail, images));
      }
      if (!footprint) throw new BoardInputError("Give a component or a footprint.");
      const found = (await library.searchFootprints({ query: footprint, limit: MAX_FOUND })).footprints;
      const matches = found.filter((item) => item.id === footprint || item.name.toLowerCase() === footprint.trim().toLowerCase());
      const [match] = matches;
      if (!match) throw new BoardInputError(`The library has no footprint "${footprint}".${found.length ? ` Near matches: ${found.slice(0, 8).map((item) => item.name).join(", ")}.` : " Look for one with library_search_footprints."}`);
      if (matches.length > 1) throw new BoardInputError(`${matches.length} different footprints are named "${footprint}". Give the id: ${matches.map((item) => item.id).join(", ")}.`);
      const preview = match.preview!;
      const pads = [...padsByNumber(preview.pads)];
      return success(context, `Footprint ${match.name}: ${preview.pads.length} pads.`, { footprintId: match.id, footprint: footprintFacts(preview),
        pads: pads.slice(0, MAX_LISTED_PADS).map(([number, own]) => ({ pad: number, shape: own[0]!.shape, ...padRow(own) })), ...(pads.length > MAX_LISTED_PADS ? { more_pads: pads.length - MAX_LISTED_PADS } : {}),
        notes: [...(match.unusable ? [match.unusable] : []), ...footprintNotes(preview)], ...(images ? componentPicture(images, { name: match.name, footprint: preview }) : {}) });
    },
  });
}

async function componentDetail(library: LibrarySDK, wanted: string, footprint: string | undefined): Promise<LibraryComponentPlacementDetail> {
  const { id, name } = await findComponent(library, wanted);
  const detail = await library.resolveComponentForPlacement(id);
  if (!detail) throw new BoardInputError(`${name} cannot be read: its symbol or footprint is missing in the library.`);
  if (!footprint) return detail;
  const key = footprint.trim().toLowerCase();
  const variant = detail.footprintVariants.find((item) => item.footprintId === footprint || item.name.toLowerCase() === key || item.variantLabel.toLowerCase() === key);
  const other = variant && await library.resolveComponentForPlacement(id, { footprintId: variant.footprintId });
  if (!other) throw new BoardInputError(`${name} has no footprint "${footprint}". It has: ${detail.footprintVariants.map((item) => item.name).join(", ")}.`);
  return other;
}

/** What a user sees on the page of a component. */
export function componentView({ component, symbol, footprint, footprintVariants }: LibraryComponentPlacementDetail, images: McpImages | null): Record<string, unknown> {
  const preview = footprint.preview?.pads.length ? footprint.preview : null;
  const byNumber = padsByNumber(preview?.pads ?? []);
  const padsOf = (pin: string): FootprintRenderSourcePad[] => {
    const mapped = footprint.pinMap?.filter((entry) => entry.pinNumber === pin).map((entry) => entry.padNumber) ?? [];
    return (mapped.length ? mapped : [pin]).flatMap((number) => byNumber.get(number) ?? []);
  };
  const used = new Set(symbol.pins.flatMap((pin) => padsOf(pin.number?.trim() ?? "")).map((pad) => pad.number.trim()));
  const unused = [...byNumber.keys()].filter((number) => !used.has(number));
  return {
    componentId: component.id, name: component.name, description: component.description, tags: component.tags, can_be_edited: !component.isBuiltin,
    bom: { manufacturer: component.manufacturer ?? null, part_number: component.manufacturerPartNumber ?? null, lcsc: component.lcscPartNumber ?? null, supplier: component.supplier ?? null, datasheet_url: component.datasheetUrl ?? null },
    reference_prefix: symbol.referencePrefix,
    footprints: footprintVariants.map((item) => ({ name: item.name, ...(item.variantLabel === item.name ? {} : { label: item.variantLabel }), pads_and_holes: item.padCount, ...(item.isDefault ? { is_default: true } : {}) })),
    footprint: preview ? footprintFacts(preview) : null,
    pin_to_pad: symbol.pins.slice(0, MAX_LISTED_PADS).map(({ number, name, electricalType }) => {
      const own = padsOf(number?.trim() ?? "");
      const numbers = [...padsByNumber(own).keys()];
      const pad = numbers.length === 1 ? numbers[0]! : numbers;
      return { pin: number, name, type: electricalType, ...(own.length ? { ...(pad === number?.trim() ? {} : { pad }), ...padRow(own) } : { pad: null }) };
    }),
    ...(symbol.pins.length > MAX_LISTED_PADS ? { more_pins: symbol.pins.length - MAX_LISTED_PADS } : {}),
    ...(unused.length ? { pads_without_pin: unused.slice(0, MAX_LISTED_PADS) } : {}),
    notes: preview ? footprintNotes(preview) : ["The component has no footprint: it can stand in the schematic, but not on the board."],
    ...(images ? componentPicture(images, { name: component.name, referencePrefix: symbol.referencePrefix ?? undefined, symbol: symbol.preview, ...(preview ? { footprint: preview } : {}) }) : {}),
  };
}

export function footprintSearchTool(deps: RenderToolDeps): AiTool {
  return boardTool(deps, {
    name: "library_search_footprints", effect: "read",
    description: "Find or list footprints (land patterns, packages) of the library by name: {query:\"SOIC 8\"} or {pads:3}. The nearest names come first, with number of pads, size and pitch, to compare with a datasheet. Without query it lists all. " +
      "A footprint found here can be used in library_create_component and library_edit_component as {existing:name}. For components use library_search_components.",
    properties: {
      query: { type: "string", description: "Parts of the name, e.g. \"SOT-23\", \"0603\", \"header 2x03\"." },
      pads: { type: "integer", minimum: 1, description: "Only footprints with this many pads." },
      limit: { type: "integer", minimum: 1, maximum: MAX_FOUND, description: `Default ${DEFAULT_FOUND}.` },
    },
    common: {},
    async execute(context, args) {
      const { query, pads, limit = DEFAULT_FOUND } = args as { query?: string; pads?: number; limit?: number };
      const { footprints, total } = await libraryOf(deps.context).searchFootprints({ query, padCount: pads, limit });
      const names = footprints.map((item) => item.name);
      return success(context, footprints.length ? `${footprints.length} of ${total} footprints: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""}.` : "No footprint has such a name. Search with fewer words, or draw it from the datasheet with pads.", {
        total, footprints: footprints.map((item) => {
          const { name, holes, ...facts } = footprintFacts(item.preview!) as { name: string; holes?: unknown[] };
          return { name: item.name, ...(names.filter((other) => other === item.name).length > 1 ? { id: item.id } : {}), ...facts, ...(holes ? { holes: holes.length } : {}), ...(item.unusable ? { cannot_be_used: item.unusable } : {}) };
        }) });
    },
  });
}
