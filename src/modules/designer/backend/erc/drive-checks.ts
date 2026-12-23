import type {
  DesignerDerivedNet,
  ErcViolation,
} from "../../../../sdks/designer";
import { pinDeclaresPowerSource } from "../pin-electrical-intent";
import { pinAnchors, type LogicalPin } from "./logical-pins";

const SIGNAL_DRIVER_TYPES = new Set([
  "output",
  "bidirectional",
  "tri_state",
  "power_out",
  "passive",
  "open_collector",
  "open_emitter",
]);

/** Labels and power ports name nets; pins and explicit local intent establish drive. */
export function checkNetDrive(
  net: DesignerDerivedNet,
  pins: readonly LogicalPin[],
): ErcViolation[] {
  const violations: ErcViolation[] = [];
  const externalSource = pins.some((entry) =>
    entry.pins.some(pinDeclaresPowerSource),
  );
  const checks = [
    {
      type: "input",
      code: "UNDRIVEN_INPUT_PIN",
      severity: "warning" as const,
      driven:
        externalSource ||
        pins.some(({ pin }) => SIGNAL_DRIVER_TYPES.has(pin.electricalType)),
      message: `Only inputs are on net "${net.name}". Nothing drives it`,
    },
    {
      type: "power_in",
      code: "UNDRIVEN_POWER_PIN",
      severity: "error" as const,
      driven:
        externalSource ||
        pins.some(({ pin }) => pin.electricalType === "power_out"),
      message: `Nothing supplies power to net "${net.name}". Connect a supply, or set the pin that brings it in to External power source`,
    },
  ];
  for (const check of checks) {
    const inputs = pins.filter(({ pin }) => pin.electricalType === check.type);
    if (check.driven || inputs.length === 0) continue;
    violations.push({
      code: check.code,
      severity: check.severity,
      message: check.message,
      anchors: [{ kind: "net", netId: net.id }, ...pinAnchors(inputs)],
    });
  }
  return violations;
}

/**
 * Pin types that must not share a net, because both sides can hold the line at
 * once and a large current then flows between them:
 *  - `output` and `power_out` hold their level all the time, so nothing else
 *    that drives may join them. An open collector pulls low and an open emitter
 *    pulls high against that level.
 *  - A tri-state pin on a supply fights it whenever it is enabled.
 * Left out on purpose, because they are ordinary circuits: open collectors
 * wired together, tri-state and bidirectional pins sharing a bus with each
 * other or with one output.
 */
const FIGHTS: ReadonlyArray<readonly [string, string]> = [
  ["output", "output"],
  ["output", "power_out"],
  ["output", "open_collector"],
  ["output", "open_emitter"],
  ["power_out", "power_out"],
  ["power_out", "open_collector"],
  ["power_out", "open_emitter"],
  ["power_out", "tri_state"],
];

function fight(a: string, b: string): boolean {
  return FIGHTS.some(
    ([one, other]) => (a === one && b === other) || (a === other && b === one),
  );
}

/** One violation per net, naming every pin that takes part in a conflict. */
export function checkDriverConflicts(
  net: DesignerDerivedNet,
  pins: readonly LogicalPin[],
): ErcViolation[] {
  const fighting = pins.filter((entry) =>
    pins.some(
      (other) =>
        other !== entry &&
        fight(entry.pin.electricalType, other.pin.electricalType),
    ),
  );
  if (fighting.length === 0) return [];
  return [
    {
      code: "OUTPUT_OUTPUT_SHORT",
      severity: "error",
      message: `Outputs drive against each other on net "${net.name}": ${fighting
        .map(({ label }) => label)
        .join(", ")}`,
      anchors: [{ kind: "net", netId: net.id }, ...pinAnchors(fighting)],
    },
  ];
}
