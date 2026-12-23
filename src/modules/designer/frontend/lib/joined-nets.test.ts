import { expect, test } from "vitest";
import type { DesignerNet } from "../../../../sdks";
import { joinedNetMessages } from "./joined-nets";

const net = (name: string, ...pinIds: string[]) =>
  ({ id: name, name, pinIds }) as DesignerNet;

test("an edit that joins two connected nets names both and the result", () => {
  const [message, ...rest] = joinedNetMessages(
    { nets: [net("Net_1", "r1:1", "r2:1"), net("Net_3", "r3:1", "r4:1")] },
    { nets: [net("SDA", "r1:1", "r2:1", "r3:1", "r4:1")] },
  );
  expect(message).toMatch(/^Joined Net_1 and Net_3\. The net is now SDA\. .*Z undoes it\.$/);
  expect(rest).toEqual([]);
});

test("wiring a free pin and renaming a net say nothing", () => {
  const nets = [net("Net_1", "r1:1", "r2:1"), net("Net_2", "r3:1")];
  expect(
    joinedNetMessages({ nets }, { nets: [net("Net_1", "r1:1", "r2:1", "r3:1")] }),
  ).toEqual([]);
  expect(
    joinedNetMessages({ nets }, { nets: [net("SDA", "r1:1", "r2:1")] }),
  ).toEqual([]);
});
