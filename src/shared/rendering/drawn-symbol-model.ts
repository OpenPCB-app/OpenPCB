import { PIN_NAME_GAP_MM, PIN_NUMBER_GAP_MM } from "./index";
import { buildSymbolRenderModel } from "./symbol-preview-builder";
import type { PreviewLabel, SymbolRenderModel, SymbolRenderModelPin, SymbolRenderSource } from "./types";

/**
 * The render model of a symbol drawn in OpenPCB. The builder of rendering-core
 * writes the names of pins at the top and the bottom outside the body, over
 * their own numbers, and the numbers over the pins. Here the names stand inside,
 * as at the sides, and the numbers on the left of the middle of the pin.
 * The editor writes the value of a part right under its reference, where the
 * builder leaves no room for it above the outline; so the reference moves up.
 */
export function drawnSymbolModel(source: SymbolRenderSource): SymbolRenderModel {
  const model = buildSymbolRenderModel(source, { preserveOrigin: true });
  const upright = new Map(
    model.pins
      .filter(({ anchor, bodyEnd }) => Math.abs(bodyEnd.y - anchor.y) > Math.abs(bodyEnd.x - anchor.x))
      .flatMap((pin): Array<[string, SymbolRenderModelPin]> => [[`${pin.id}:name`, pin], [`${pin.id}:number`, pin]]),
  );
  let lift = 0;
  const labels = model.labels.map((label): PreviewLabel => {
    if (label.role === "reference") {
      lift = label.fontSizeMm;
      return { ...label, at: { x: label.at.x, y: label.at.y + lift } };
    }
    const pin = upright.get(label.id);
    if (!pin) return label;
    if (label.role === "pin-number") return { ...label, at: { x: pin.bodyEnd.x - PIN_NUMBER_GAP_MM, y: (pin.bodyEnd.y + pin.anchor.y) / 2 }, anchorY: "bottom" };
    const upwards = pin.bodyEnd.y > pin.anchor.y;
    return { ...label, at: { x: pin.bodyEnd.x, y: pin.bodyEnd.y + (upwards ? PIN_NAME_GAP_MM : -PIN_NAME_GAP_MM) }, anchorX: upwards ? "left" : "right" };
  });
  return { ...model, labels, bounds: model.bounds && { ...model.bounds, maxY: model.bounds.maxY + lift } };
}
