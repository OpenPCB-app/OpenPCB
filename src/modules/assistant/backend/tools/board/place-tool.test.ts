import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { capacitorBoard, type BoardFixture } from "./board-test-fixture";

let fixture: BoardFixture;
beforeEach(async () => { fixture = await capacitorBoard(); });
afterEach(() => fixture.client.close());

const place = (args: Record<string, unknown>) => fixture.client.call("pcb_place", args);
const poses = async () => Object.fromEntries((await fixture.board()).placements.map((item) => [item.reference, [item.positionMm.x, item.positionMm.y, item.rotationDeg]]));

describe("pcb_place", () => {
  test("takes patterns, and a pattern that fits nothing is refused", async () => {
    const turned = await place({ moves: [{ ref: "C?", rotation_deg: 90 }] });
    expect(turned.data).toMatchObject({ status: "applied", placed: [{ ref: "C1" }, { ref: "C2" }, { ref: "C3" }, { ref: "C4" }] });
    expect(await poses()).toEqual({ C1: [-15, 0, 90], C2: [-5, 0, 90], C3: [5, 0, 90], C4: [15, 0, 90] });
    const none = await place({ moves: [{ ref: "R*", rotation_deg: 90 }] });
    expect(none.isError).toBe(true);
    expect(none.data.errorMessage).toContain("R*");
    // All of them at one point is no arrangement.
    expect((await place({ moves: [{ ref: "C*", x_mm: 0, y_mm: 0 }] })).isError).toBe(true);
  });

  test("refuses a position far off the board, and stores nothing in its place", async () => {
    const start = await fixture.board();
    const nanometres = await place({ moves: [{ ref: "C1", x_mm: 15050000, y_mm: 5000000 }] });
    expect(nanometres.isError).toBe(true);
    expect(nanometres.data.errorMessage).toContain("which spans x -25 to 25 and y -15 to 15 mm. Positions are in mm; if you meant nanometres, that is [15.05, 5].");
    const far = await place({ moves: [{ ref: "C1", x_mm: 2500, y_mm: 0 }] });
    expect(far.data.errorMessage).toContain("C1 at [2500, 0] mm would be 2475 mm away from the board");
    expect(await fixture.board()).toEqual(start);
  });

  test("refuses a printed name far off the board", async () => {
    const start = await fixture.board();
    const { data } = await place({ moves: [{ ref: "C1", name: { x_mm: 15050000, y_mm: 5000000 } }] });
    expect(data.errorMessage).toContain("The name of C1 at [15050000, 5000000] mm would be");
    const tall = await place({ moves: [{ ref: "C1", name: { height_mm: 5000000 } }] });
    expect(tall.data.errorMessage).toContain("height_mm has the value 5000000, but no board is larger than 2000 mm.");
    expect(await fixture.board()).toEqual(start);
  });

  test("tells a part beside the board from one over its edge", async () => {
    const { data } = await place({ moves: [{ ref: "C1", x_mm: 40, y_mm: 0 }, { ref: "C2", x_mm: 25, y_mm: 0 }] });
    expect(data.placed).toMatchObject([{ ref: "C1", at_mm: [40, 0], conflicts: ["lies completely outside the board"] }, { ref: "C2", conflicts: ["reaches over the board edge"] }]);
    // Also in the first line, where nobody misses it.
    expect(data.summary).toBe("pcb_place: applied as one undo step. C1 lies completely outside the board; C2 reaches over the board edge.");
  });

  test("names the one call that repairs the tracks left behind", async () => {
    await fixture.client.call("pcb_route", { nets: ["VIN"] });
    const { data } = await place({ moves: [{ ref: "C2", x_mm: -5, y_mm: 6 }] });
    expect(data.tracks_left_behind).toMatchObject({ nets: ["VIN"] });
    const { next_step: next } = data.tracks_left_behind as { next_step: string };
    const args = JSON.parse(/pcb_route with (\{.*?\}):/.exec(next)![1]!) as Record<string, unknown>;
    expect(args).toEqual({ nets: ["VIN"], may_remove: ["VIN"] });
    const repaired = await fixture.client.call("pcb_route", args);
    // GND was never routed, so its open connection is the one error left.
    expect(repaired.data).toMatchObject({ status: "applied", routing: { routed: 3, not_routed: 0 }, drc: { errors: 1, new_count: 0 }, summary: "pcb_route: applied as one undo step. All 3 connection(s) routed." });
  });
});
