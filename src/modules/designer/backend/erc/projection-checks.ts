import type {
  DesignerDerivedNet,
  DesignerPrimitive,
  DesignerSchematicProjection,
  ErcAnchor,
  ErcViolation,
} from "../../../../sdks/designer";
import type { LogicalPin } from "./logical-pins";

function portName(primitive: DesignerPrimitive): string {
  if (primitive.kind === "pwr") return primitive.railText;
  if (primitive.kind === "net_portal") return primitive.portalText;
  return "GND";
}

export function checkDetachedAnchors(
  projection: DesignerSchematicProjection,
): ErcViolation[] {
  const violations: ErcViolation[] = [];
  // Absent metadata is unknown, not proof of detachment (older projections).
  for (const label of projection.labels) {
    if (label.attached !== false) continue;
    violations.push({
      code: "UNCONNECTED_LABEL",
      severity: "warning",
      message: `Label "${label.text}" is not attached to a pin or wire`,
      anchors: [{ kind: "label", labelId: label.id }],
    });
  }
  for (const primitive of projection.primitives) {
    if (primitive.kind === "junction" || primitive.attached !== false) continue;
    violations.push({
      code: "UNCONNECTED_PORT",
      severity: "warning",
      message: `Port "${portName(primitive)}" is not attached to a pin or wire`,
      anchors: [{ kind: "primitive", primitiveId: primitive.id }],
    });
  }
  return violations;
}

/** The labels and net portals that give a net its name(s). */
function nameAnchors(
  net: DesignerDerivedNet,
  projection: DesignerSchematicProjection,
): ErcAnchor[] {
  const [labelIds, primitiveIds] = [
    new Set(net.labelIds),
    new Set(net.primitiveIds),
  ];
  return [
    ...projection.labels
      .filter((label) => labelIds.has(label.id) && label.text.trim() !== "")
      .map((label) => ({ kind: "label" as const, labelId: label.id })),
    ...projection.primitives
      .filter(
        (primitive) =>
          primitiveIds.has(primitive.id) &&
          primitive.kind === "net_portal" &&
          primitive.portalText.trim() !== "",
      )
      .map((primitive) => ({
        kind: "primitive" as const,
        primitiveId: primitive.id,
      })),
  ];
}

export function checkNetDiagnostics(
  projection: DesignerSchematicProjection,
): ErcViolation[] {
  const netById = new Map(projection.nets.map((net) => [net.id, net] as const));
  return (projection.netDiagnostics ?? []).map((diagnostic) => {
    const net = netById.get(diagnostic.netRoot);
    return {
      code: diagnostic.code,
      severity: "warning",
      message: diagnostic.detail,
      anchors: [
        { kind: "net", netId: diagnostic.netRoot },
        ...(net && diagnostic.code === "NET_NAME_CONFLICT"
          ? nameAnchors(net, projection)
          : []),
      ],
    };
  });
}

/**
 * A named net that reaches fewer than two pins: most often a misspelt name,
 * which leaves the connection open on the board. Same names are one net already,
 * so this counts every place the name is used. Power and ground ports are left
 * out, because a supply that feeds a single pin is ordinary.
 */
export function checkSinglePinNames(
  projection: DesignerSchematicProjection,
  pinsByNet: ReadonlyMap<string, readonly LogicalPin[]>,
): ErcViolation[] {
  const railIds = new Set(
    projection.primitives
      .filter(({ kind }) => kind === "gnd" || kind === "pwr")
      .map(({ id }) => id),
  );
  return projection.nets.flatMap((net): ErcViolation[] => {
    const pins = pinsByNet.get(net.id) ?? [];
    if (pins.length >= 2) return [];
    // A name that touches nothing at all is reported as unattached.
    if (pins.length === 0 && net.wireIds.length === 0) return [];
    if (net.primitiveIds.some((id) => railIds.has(id))) return [];
    if (pins.some((entry) => entry.pins.some(isNoConnect))) return [];
    const anchors = nameAnchors(net, projection);
    if (anchors.length === 0) return [];
    return [
      {
        code: "SINGLE_PIN_NET_NAME",
        severity: "warning",
        message: `Net name "${net.name}" reaches ${pins.length === 1 ? `only one pin (${pins[0]!.label})` : "no pin"}. Check the spelling, or connect the other end`,
        anchors,
      },
    ];
  });
}

/** Deliberately unused; its own rules say when such a pin is wired up. */
function isNoConnect(pin: LogicalPin["pin"]): boolean {
  return (
    pin.electricalType === "no_connect" || pin.electricalIntent === "no_connect"
  );
}
