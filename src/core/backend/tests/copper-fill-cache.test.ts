/**
 * Zone fills are remembered by their whole input (copper-pour contract 04 §9).
 * A remembered fill, one from the worker and one from a kernel that has seen no
 * board yet must be the same copper, bit for bit.
 */
import { afterAll, describe, expect, test } from "bun:test";
import type { DesignerPcbProjection } from "../../../sdks/designer";
import {
  disposeDrcWorker,
  fillOnDrcWorker,
} from "../../../shared/drc/worker/drc-worker-client";
import {
  collectCopperZones,
  collectKeepouts,
  pourParamsForZone,
  zonePourNets,
} from "../../../shared/pcb-areas";
import * as kernel from "../../../shared/rendering/copper-fill/copper-fill-geometry";
import { ContentCache } from "../../../shared/rendering/copper-fill/content-cache";
import { pourBaseParams } from "../../../shared/rendering/copper-fill/projection-pours";
import { edited, seeded, zonedBoard } from "./helpers/zoned-board";

afterAll(disposeDrcWorker);

function fillParams(
  board: DesignerPcbProjection,
): kernel.CopperFillPourParams[] {
  const { layerCount, designRules } = board.board;
  const { zones } = collectCopperZones({
    zones: board.zones,
    layerCount,
    knownNetIds: new Set(Object.keys(board.netNames)),
  });
  const { keepouts } = collectKeepouts({ keepouts: board.keepouts, layerCount });
  const nets = zonePourNets(board.board, board.netNames);
  const base = pourBaseParams({ ...board, padNets: board.padNets! });
  return zones.map((zone) => ({
    ...base,
    ...pourParamsForZone(zone, designRules, keepouts, zones, nets),
  }));
}

const missing = (params: kernel.CopperFillPourParams[]): string[] =>
  params.flatMap((one) => kernel.missingFillKey(kernel.preparePour(one)) ?? []);

let kernels = 0;
/** A module instance of its own, with an empty memory. */
async function newKernel(): Promise<typeof kernel> {
  kernels += 1;
  return import(
    `../../../shared/rendering/copper-fill/copper-fill-geometry.ts?${kernels}`
  );
}

describe("remembered zone fills", () => {
  test("equal a new fill after every edit, whatever thread made them", async () => {
    for (const seed of [1, 2]) {
      const random = seeded(seed);
      let board = zonedBoard(seed, { parts: 10, widthMm: 30, heightMm: 24 });
      let reused = 0;
      let fromWorker = 0;
      for (let step = 0; step < 6; step += 1) {
        const params = fillParams(board);
        const { buildCopperFillIslands } = await newKernel();
        const expected = params.map(buildCopperFillIslands);
        const keys = missing(params);
        reused += params.length - keys.length;
        if (step % 2 === 0) {
          await fillOnDrcWorker(keys);
          fromWorker += keys.length - missing(params).length;
        }
        expect(params.map(kernel.buildCopperFillIslands)).toStrictEqual(expected);
        expect(missing(params)).toEqual([]);
        board = edited(board, random);
      }
      expect(reused).toBeGreaterThan(0);
      expect(fromWorker).toBeGreaterThan(0);
    }
  });

  test("a track on one layer leaves the fills of the others alone", () => {
    const board = zonedBoard(4, { parts: 10, widthMm: 30, heightMm: 24 });
    fillParams(board).forEach(kernel.buildCopperFillIslands);
    const [track] = board.traces;
    const wider = fillParams({
      ...board,
      traces: board.traces.map((one) =>
        one === track ? { ...one, widthMm: one.widthMm + 0.1 } : one,
      ),
    });
    const refilled = wider.filter((one) => missing([one]).length > 0);
    expect(refilled.length).toBeGreaterThan(0);
    expect(new Set(refilled.map(({ layer }) => layer))).toEqual(
      new Set([track!.layer]),
    );
  });

  test("the rule for loose islands is not part of the fill", () => {
    const fills = [5, 6, 7, 8].flatMap((seed) =>
      fillParams(zonedBoard(seed, { parts: 10, widthMm: 30, heightMm: 24 })),
    );
    let removed = 0;
    for (const params of fills) {
      const all = kernel.buildCopperFillIslands({ ...params, islandRemoval: "never" });
      const attached = all.islands.filter((island) => island.attached);
      const always = { ...params, islandRemoval: "always" } as const;
      expect(missing([always])).toEqual([]);
      // A zone that nothing touches keeps its copper (04 §8).
      const kept = attached.length > 0 ? attached : all.islands;
      expect(kernel.buildCopperFillIslands(always).islands).toEqual(kept);
      removed += all.islands.length - kept.length;
    }
    expect(removed).toBeGreaterThan(0);
  });

  test("a number that JSON cannot write is never remembered", () => {
    const [params] = fillParams(
      zonedBoard(6, { parts: 10, widthMm: 30, heightMm: 24 }),
    );
    const broken = { ...params!, minThicknessMm: Number.NaN };
    kernel.buildCopperFillIslands(broken);
    expect(missing([broken])).toEqual([]);
    expect(missing([{ ...params!, minThicknessMm: 0 }])).toHaveLength(1);
  });
});

describe("ContentCache", () => {
  test("drops what was used longest ago, and keeps the last entries whatever their size", () => {
    const cache = new ContentCache<number>({ maxBytes: 10, minEntries: 2 });
    cache.set("a", 1, 3);
    cache.set("b", 2, 3);
    expect(cache.get("a")).toBe(1);
    cache.set("c", 3, 3);
    expect([cache.has("a"), cache.has("b"), cache.has("c")]).toEqual([true, false, true]);
    cache.set("d", 4, 100);
    expect([cache.has("a"), cache.has("c"), cache.has("d")]).toEqual([false, true, true]);
    cache.set("d", 4, 1);
    cache.set("e", 5, 1);
    expect([cache.has("c"), cache.has("d"), cache.has("e")]).toEqual([true, true, true]);
  });
});
