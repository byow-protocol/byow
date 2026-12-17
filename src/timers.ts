// Time limits that somebody else chose, made safe to hand to a timer. Zero dependencies.

/**
 * The longest wait a timer can hold. Asked for more, `Infinity` included, browsers and Node do not wait at all: the timer fires at once.
 * About 24.8 days.
 */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * A limit somebody chose, as a timer can hold it. More than that is as long as a timer can wait, so `Infinity` means "as long as it takes".
 * Anything that is not a positive number is the default: a limit that came out as NaN must not end a request before it has begun.
 */
export const waitMs = (ms: number | undefined, fallback: number): number => (typeof ms === "number" && ms > 0 ? Math.min(ms, MAX_TIMER_MS) : fallback);
