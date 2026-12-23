import type { PcbNetClass } from "../../sdks/designer";

/**
 * What DRC skipped because no net class carries its input: a run without
 * findings must not pass for an approval of a 10 A or a mains board. `null`
 * when some class has a current and some class has a voltage.
 */
export function uncheckedElectrical(
  netClasses: readonly PcbNetClass[],
): string | null {
  const noCurrent = netClasses.every((c) => c.currentA === undefined);
  const noVoltage = netClasses.every(
    (c) => c.voltageV === undefined && c.voltageMinV === undefined,
  );
  if (noCurrent && noVoltage)
    return "Not checked: trace width for current and spacing for voltage. No net class has a current or voltage.";
  if (noCurrent)
    return "Not checked: trace width for current. No net class has a current.";
  if (noVoltage)
    return "Not checked: spacing for voltage. No net class has a voltage.";
  return null;
}
