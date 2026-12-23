import type { FootprintRenderModel } from "../../../shared/rendering/types";

/** Narrows the untyped `normalized.preview` of a library footprint row. */
export function isFootprintRenderModel(
  value: unknown,
): value is FootprintRenderModel {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "footprint" &&
    Array.isArray((value as { pads?: unknown }).pads)
  );
}
