// A time limit that a site or a wallet chose, before it reaches a timer. What happens in each carrier when one is too long is in that
// carrier's own tests, and in real browsers in e2e/byow.e2e.ts.
import { describe, expect, it } from "vitest";
import { MAX_TIMER_MS, waitMs } from "../src/timers.js";

describe("a time limit somebody chose", () => {
  it("is kept when a timer can hold it, and is as long as a timer can wait when it cannot", () => {
    for (const fits of [1, 0.5, 1500, 300_000, MAX_TIMER_MS]) expect(waitMs(fits, 300_000)).toBe(fits);
    for (const tooLong of [Infinity, MAX_TIMER_MS + 1, 30 * 24 * 3600 * 1000, Number.MAX_VALUE]) expect(waitMs(tooLong, 300_000)).toBe(MAX_TIMER_MS);
    expect(MAX_TIMER_MS).toBe(2147483647);
  });

  it("is the default when it is not a positive number", () => {
    for (const none of [undefined, NaN, 0, -1, -Infinity, "5000", null, {}]) expect(waitMs(none as never, 300_000)).toBe(300_000);
  });
});
