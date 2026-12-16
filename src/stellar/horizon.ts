// The Stellar ledger through a Horizon server: who may sign for an account, to take a transaction, and what became of one.
// Zero dependencies.

import { STELLAR_CHAINS } from "./profile.js";
import type { LedgerAccount } from "./verify.js";
import type { StellarNetwork } from "./wallet.js";

/** The Stellar Development Foundation's public servers. */
const PUBLIC: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(STELLAR_CHAINS).map(([id, c]) => [id, c.horizon]));

export interface Horizon extends StellarNetwork {
  /** For keyMayActForAccount, stellarVerified({ account }) and buildPayment. null when the account does not exist. */
  account(address: string, chain: string): Promise<(LedgerAccount & { sequence: string }) | null>;
  /** A transaction the ledger has, or null when it has none by this hash. `successful` false means that it was charged for and did nothing. */
  transaction(hash: string, chain: string): Promise<{ hash: string; ledger: number; successful: boolean; envelope_xdr: string } | null>;
}

/** `servers` is one URL, or one per chain id. */
export function horizon(servers: string | Readonly<Record<string, string>> = PUBLIC): Horizon {
  const at = (chain: string, path: string): string => {
    const base = typeof servers === "string" ? servers : servers[chain];
    if (!base) throw new TypeError(`no Horizon server for ${chain}`);
    return base.replace(/\/$/, "") + path;
  };
  const read = async (chain: string, path: string): Promise<any> => {
    const r = await fetch(at(chain, path), { signal: AbortSignal.timeout(15_000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Horizon did not answer (${r.status})`);
    return r.json();
  };
  return {
    // Horizon answers once the transaction is in a ledger, or when the network has refused it.
    async submit(chain, xdr) {
      const r = await fetch(at(chain, "/transactions"), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ tx: xdr }) });
      if (r.status >= 500) throw new Error(`Horizon did not answer (${r.status})`);
      const body = (await r.json()) as { successful?: boolean };
      return { accepted: r.ok && body.successful !== false };
    },
    account: (address, chain) => read(chain, `/accounts/${encodeURIComponent(address)}`),
    transaction: (hash, chain) => read(chain, `/transactions/${encodeURIComponent(hash)}`),
  };
}
