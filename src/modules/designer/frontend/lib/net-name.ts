import type {
  DesignerBatchableCommand,
  DesignerDerivedNet,
  DesignerSchematicProjection,
  DesignerWire,
} from "../../../../sdks";
import { snapCoordinateNm } from "../../../../shared/domain/editor-grid";
import { SCHEMATIC_GRID_NM } from "../types";

type PointNm = { x: number; y: number };

/** The middle of the longest straight piece, on the grid when the piece reaches it. */
function labelPointOn(wire: DesignerWire): PointNm {
  const points = wire.pointsNm;
  const length = (index: number): number =>
    Math.abs(points[index]!.x - points[index - 1]!.x) +
    Math.abs(points[index]!.y - points[index - 1]!.y);
  let longest = 1;
  for (let index = 2; index < points.length; index += 1)
    if (length(index) > length(longest)) longest = index;
  const [a, b] = [points[longest - 1]!, points[longest] ?? points[0]!];
  const middle = (from: number, to: number): number => {
    const exact = Math.round((from + to) / 2);
    const snapped = snapCoordinateNm(exact, SCHEMATIC_GRID_NM);
    const inside =
      snapped > Math.min(from, to) && snapped < Math.max(from, to);
    return inside ? snapped : exact;
  };
  return { x: middle(a.x, b.x), y: middle(a.y, b.y) };
}

/**
 * One edit that gives the net of a wire another name. Every label, power port and
 * net portal that carries the present name gets the new one, so the net stays in one
 * piece; a net without a name of its own gets a label on the wire. Null when a ground
 * port names the net: ground cannot be renamed.
 */
export function renameNetCommands(
  projection: Pick<DesignerSchematicProjection, "labels" | "primitives">,
  net: DesignerDerivedNet,
  wire: DesignerWire,
  name: string,
): DesignerBatchableCommand[] | null {
  const primitives = projection.primitives.filter(({ id }) =>
    net.primitiveIds.includes(id),
  );
  if (primitives.some(({ kind }) => kind === "gnd")) return null;
  const carriesName = (text: string): boolean =>
    text.trim().toUpperCase() === net.name.toUpperCase();
  const carriers: DesignerBatchableCommand[] = [
    ...projection.labels
      .filter(({ id, text }) => net.labelIds.includes(id) && carriesName(text))
      .map(({ id, positionNm }) => ({
        type: "upsert_label" as const,
        labelId: id,
        text: name,
        positionNm,
      })),
    ...primitives.flatMap((primitive) =>
      (primitive.kind === "pwr" && carriesName(primitive.railText)) ||
      (primitive.kind === "net_portal" && carriesName(primitive.portalText))
        ? [
            {
              type: "update_primitive_text" as const,
              primitiveId: primitive.id,
              text: name,
            },
          ]
        : [],
    ),
  ];
  return carriers.length > 0
    ? carriers
    : [{ type: "upsert_label", text: name, positionNm: labelPointOn(wire) }];
}
