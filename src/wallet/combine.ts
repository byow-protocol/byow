// A wallet that works on several chains is several sets of handlers behind one screen.
// Zero dependencies.

import type { Handler } from "./core.js";

/** What each family's `...Handlers()` returns: spread one into createWalletServer or createWalletCore, or combine several. */
export interface HandlerSet {
  handlers: Record<string, Handler>;
  transactions: Record<string, "*" | string[]>;
  /** What its signer signs for. Leave it out of a set of your own, and list the wallet's chains in `info`. */
  chains?: readonly string[];
}

/** `createWalletServer({ info, ...combine(xrplHandlers(x), evmHandlers(e), stellarHandlers(s)) })` */
export function combine(...sets: HandlerSet[]): HandlerSet {
  const out: HandlerSet = { handlers: {}, transactions: {} };
  for (const set of sets) {
    for (const [method, handler] of Object.entries(set.handlers)) {
      if (Object.hasOwn(out.handlers, method)) throw new TypeError(`two handler sets both define ${method}`);
      out.handlers[method] = handler;
    }
    Object.assign(out.transactions, set.transactions);
  }
  if (sets.every((s) => s.chains)) out.chains = sets.flatMap((s) => s.chains!);
  return out;
}
