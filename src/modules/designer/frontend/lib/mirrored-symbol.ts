import type { SymbolRenderModel } from "../../../../shared/rendering";

type Graphic = SymbolRenderModel["graphics"][number];
type Point = { readonly x: number; readonly y: number };

const flip = ({ x, y }: Point): Point => ({ x: -x, y });
const OTHER_SIDE = { left: "right", center: "center", right: "left" } as const;

function mirroredGraphic(graphic: Graphic): Graphic {
  switch (graphic.kind) {
    case "line":
      return { ...graphic, a: flip(graphic.a), b: flip(graphic.b) };
    case "rect":
      return { ...graphic, x: -graphic.x - graphic.width };
    case "circle":
      return { ...graphic, center: flip(graphic.center) };
    case "arc3":
      return {
        ...graphic,
        start: flip(graphic.start),
        mid: flip(graphic.mid),
        end: flip(graphic.end),
      };
    case "polyline":
      return { ...graphic, points: graphic.points.map(flip) };
    case "bezier": {
      const [a, b, c, d] = graphic.points;
      return { ...graphic, points: [flip(a), flip(b), flip(c), flip(d)] };
    }
  }
}

/**
 * The symbol of a mirrored part. The coordinates are mirrored, not the group that draws
 * them: a line of LineSegments2 disappears under a negative scale, because its triangles
 * are built on the screen and the renderer then takes their front for their back.
 */
export function mirroredSymbol(model: SymbolRenderModel): SymbolRenderModel {
  const { bounds } = model;
  return {
    ...model,
    graphics: model.graphics.map(mirroredGraphic),
    pins: model.pins.map((pin) => ({
      ...pin,
      anchor: flip(pin.anchor),
      bodyEnd: flip(pin.bodyEnd),
    })),
    // The letters stay readable; a text beside a pin stays outside the body.
    labels: model.labels.map((label) => ({
      ...label,
      at: flip(label.at),
      anchorX: OTHER_SIDE[label.anchorX],
    })),
    bounds: bounds && { ...bounds, minX: -bounds.maxX, maxX: -bounds.minX },
  };
}
