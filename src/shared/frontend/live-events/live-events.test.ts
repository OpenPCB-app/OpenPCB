import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subscribeLiveEvents } from "./live-events";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  close(): void {
    this.closed = true;
  }
}

const URL_A = "http://127.0.0.1:3000/api/modules/designer/events";
const sources = FakeEventSource.instances;
const subscriber = () => ({ onEvent: vi.fn(), onOpen: vi.fn() });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", FakeEventSource);
  sources.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("subscribeLiveEvents", () => {
  it("shares one connection per URL and closes it with the last subscriber", () => {
    const a = subscriber();
    const b = subscriber();
    const leaveA = subscribeLiveEvents(URL_A, a);
    sources[0]!.onopen!();
    const leaveB = subscribeLiveEvents(URL_A, b);
    expect(sources).toHaveLength(1);
    expect(b.onOpen).toHaveBeenCalledTimes(1);

    sources[0]!.onmessage!({ data: '{"type":"x"}' });
    sources[0]!.onmessage!({ data: "not json" });
    expect(a.onEvent.mock.calls).toEqual([[{ type: "x" }]]);
    expect(b.onEvent.mock.calls).toEqual([[{ type: "x" }]]);

    leaveA();
    leaveA();
    expect(sources[0]!.closed).toBe(false);
    leaveB();
    expect(sources[0]!.closed).toBe(true);
    subscribeLiveEvents(URL_A, a)();
    expect(sources).toHaveLength(2);
  });

  it("backs off exponentially, resets on open, and reports every reconnect", () => {
    const a = subscriber();
    const leave = subscribeLiveEvents(URL_A, a);
    for (const [index, wait] of [1_000, 2_000, 4_000].entries()) {
      sources[index]!.onerror!();
      expect(sources[index]!.closed).toBe(true);
      vi.advanceTimersByTime(wait - 1);
      expect(sources).toHaveLength(index + 1);
      vi.advanceTimersByTime(1);
      expect(sources).toHaveLength(index + 2);
    }
    sources[3]!.onopen!();
    expect(a.onOpen).toHaveBeenCalledTimes(1);
    sources[3]!.onerror!();
    vi.advanceTimersByTime(1_000);
    sources[4]!.onopen!();
    expect(a.onOpen).toHaveBeenCalledTimes(2);
    leave();
  });

  it("caps the delay and does not reconnect after the last subscriber leaves", () => {
    const leave = subscribeLiveEvents(URL_A, subscriber());
    for (let i = 0; i < 10; i += 1) {
      sources.at(-1)!.onerror!();
      vi.advanceTimersByTime(30_000);
    }
    expect(sources).toHaveLength(11);
    sources.at(-1)!.onerror!();
    leave();
    vi.advanceTimersByTime(60_000);
    expect(sources).toHaveLength(11);
  });
});
