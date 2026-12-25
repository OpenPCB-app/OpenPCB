import { expect, test } from "bun:test";
import { isValidActionId } from "./action-id";

test("the verb of an action id may hold digits, and starts with a letter", () => {
  for (const id of ["place_R1_design-1", "rot180_all_1", "Move2_x", "wire_U1.OUT__R1.1_design-1"]) expect([id, isValidActionId(id)]).toEqual([id, true]);
  for (const id of ["place", "180_all_1", "_all_1", "place_", "place__R1", "move parts_1"]) expect([id, isValidActionId(id)]).toEqual([id, false]);
});
