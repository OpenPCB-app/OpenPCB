import type {
  DesignerDerivedNet,
  DesignerSchematicProjection,
  ErcReport,
  ErcViolation,
} from "../../../../sdks/designer";
import { pinDeclaresPowerSource } from "../pin-electrical-intent";
import { checkDriverConflicts, checkNetDrive } from "./drive-checks";
import { checkPinElectricalIntent } from "./intent-checks";
import { logicalPinsOf, pinAnchors, type LogicalPin } from "./logical-pins";
import { checkElectricalMetadata } from "./metadata-checks";
import {
  checkFootprints,
  checkReferences,
  checkShortedPart,
} from "./part-checks";
import {
  checkDetachedAnchors,
  checkNetDiagnostics,
  checkSinglePinNames,
} from "./projection-checks";
import {
  checkCrowdedWires,
  checkDanglingWireEnds,
  checkWiresOverlap,
} from "./wire-checks";

/**
 * ERC runs over the schematic projection's derived nets. An error is a fault on
 * the finished board; a warning is something a correct design may contain but
 * that is usually a mistake.
 *
 *  - Pins: `UNCONNECTED_INPUT_PIN` (error for power inputs, else a warning) and
 *    `UNCONNECTED_PIN` for every other type; `NO_CONNECT_VIOLATION` for a wired
 *    library NC pin. Net derivation mints a standalone net for every isolated
 *    pin (so the renderer can still colour it), so "appears in a net" is NOT
 *    the same as "connected". See `netIsConnected`.
 *  - Drive: `OUTPUT_OUTPUT_SHORT` for outputs that fight each other; connected
 *    inputs need a signal driver, connected power inputs a power output. Labels,
 *    ports and wire stubs supply neither.
 *  - Names: two names on one net, a name that reaches one pin only, a label or
 *    port attached to nothing.
 *  - Drawing: overlapping wires, wires that end nowhere or have no free path.
 *  - Parts: shorted, duplicate or missing references, missing footprints,
 *    stacked units, unknown pin types.
 *
 * Pins of one part that a symbol stacks on one spot count as one pin
 * (`logical-pins.ts`).
 *
 * The engine is pure: takes the projection, returns a report. UI consumers
 * decide whether to render live indicators, a batch panel, or both.
 */

/**
 * Total real endpoints on a net: pins + wires + labels + primitives (power /
 * gnd / net-portal). A net with a single pin and nothing else is a standalone
 * "isolated pin" net minted by the projection for rendering — it carries no
 * electrical connection.
 */
export function netEndpointCount(net: DesignerDerivedNet): number {
  return (
    net.pinIds.length +
    net.wireIds.length +
    net.labelIds.length +
    net.primitiveIds.length
  );
}

/**
 * A net represents a genuine electrical connection for the pins on it when it
 * has another endpoint beyond a single pin: ≥2 pins, OR a wire, OR a label, OR
 * a power/gnd/net-portal primitive. Pass `pinCount` to count stacked pins once.
 */
export function netIsConnected(
  net: DesignerDerivedNet,
  pinCount: number = net.pinIds.length,
): boolean {
  return (
    pinCount >= 2 ||
    net.wireIds.length > 0 ||
    net.labelIds.length > 0 ||
    net.primitiveIds.length > 0
  );
}

/** Inputs that float when nothing is attached. */
const INPUT_TYPES = new Set([
  "input",
  "bidirectional",
  "tri_state",
  "power_in",
]);

/** The rest that should lead somewhere. `free` pins have nothing behind them. */
const OTHER_CONNECTABLE_TYPES = new Set([
  "output",
  "passive",
  "power_out",
  "open_collector",
  "open_emitter",
  "unspecified",
]);

function checkUnconnectedPin(entry: LogicalPin): ErcViolation[] {
  const { pin, pins, label } = entry;
  const input = INPUT_TYPES.has(pin.electricalType);
  if (!input && !OTHER_CONNECTABLE_TYPES.has(pin.electricalType)) return [];
  if (pins.some((each) => each.electricalIntent === "no_connect")) return [];
  const powerIn = pin.electricalType === "power_in";
  if (powerIn && pins.some(pinDeclaresPowerSource)) return [];
  return [
    {
      code: input ? "UNCONNECTED_INPUT_PIN" : "UNCONNECTED_PIN",
      severity: powerIn ? "error" : "warning",
      message: powerIn
        ? `${label} is a power pin but is not connected. Wire it to its supply`
        : `${label} is not connected. Wire it, or mark it no-connect`,
      anchors: pinAnchors([entry]),
    },
  ];
}

export function runErc(projection: DesignerSchematicProjection): ErcReport {
  const pinsOfPart = projection.parts.map(logicalPinsOf);
  const allPins = pinsOfPart.flat();
  const netOfPin = new Map<string, DesignerDerivedNet>();
  for (const net of projection.nets)
    for (const pinId of net.pinIds) netOfPin.set(pinId, net);
  const pinsByNet = new Map<string, LogicalPin[]>();
  for (const entry of allPins) {
    const net = netOfPin.get(entry.pin.id);
    if (!net) continue;
    const pins = pinsByNet.get(net.id);
    if (pins) pins.push(entry);
    else pinsByNet.set(net.id, [entry]);
  }
  const connectedNets = projection.nets.filter((net) =>
    netIsConnected(net, pinsByNet.get(net.id)?.length ?? 0),
  );
  const connectedPinIds = new Set(connectedNets.flatMap((net) => net.pinIds));
  const isConnected = (entry: LogicalPin) => connectedPinIds.has(entry.pin.id);

  const violations: ErcViolation[] = [
    ...allPins
      .filter((entry) => !isConnected(entry))
      .flatMap(checkUnconnectedPin),
    ...projection.nets.flatMap((net) =>
      checkDriverConflicts(net, pinsByNet.get(net.id) ?? []),
    ),
    ...allPins
      .filter(
        (entry) =>
          entry.pin.electricalType === "no_connect" && isConnected(entry),
      )
      .map((entry) => ({
        code: "NO_CONNECT_VIOLATION",
        severity: "error" as const,
        message: `${entry.label} is a no-connect pin of this part but is wired up. Remove the wire`,
        anchors: pinAnchors([entry]),
      })),
    ...connectedNets.flatMap((net) =>
      checkNetDrive(net, pinsByNet.get(net.id) ?? []),
    ),
    ...checkNetDiagnostics(projection),
    ...checkSinglePinNames(projection, pinsByNet),
    ...checkDetachedAnchors(projection),
    ...projection.parts.flatMap((part, index) =>
      checkShortedPart(part, pinsOfPart[index]!, netOfPin),
    ),
    ...checkReferences(projection.parts),
    ...checkFootprints(projection.parts),
    ...checkElectricalMetadata(projection),
    ...checkPinElectricalIntent(projection.parts, connectedPinIds),
    ...checkWiresOverlap(projection),
    ...checkDanglingWireEnds(projection),
    ...checkCrowdedWires(projection),
  ];

  return {
    designId: projection.designId,
    revision: projection.revision,
    violations,
    summary: {
      errors: violations.filter((v) => v.severity === "error").length,
      warnings: violations.filter((v) => v.severity === "warning").length,
      infos: violations.filter((v) => v.severity === "info").length,
    },
  };
}
