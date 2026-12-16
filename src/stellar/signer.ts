// Reference signer and network adapter for Stellar. seedSigner keeps a secret key in memory and is for demos and tests: a real
// wallet decides its own key story and implements StellarSigner itself.

import { ed25519 } from "@noble/curves/ed25519.js";
import { STELLAR_CHAINS } from "./profile.js";
import { VERSION, decodeKey, encodeKey } from "./strkey.js";
import type { LedgerAccount } from "./verify.js";
import type { StellarNetwork, StellarSigner } from "./wallet.js";

/** The secret key text (S...) of 32 random bytes. */
export const encodeSeed = (bytes: Uint8Array): string => encodeKey(VERSION.seed, bytes);

export function seedSigner(seed: string, chains: string[] = ["stellar:testnet"]): StellarSigner {
  const secret = decodeKey(VERSION.seed, seed);
  if (!secret) throw new TypeError("not a Stellar secret key (S...)");
  const address = encodeKey(VERSION.account, ed25519.getPublicKey(secret));
  return { chains, getAccount: async () => ({ address }), sign: async (hash) => ed25519.sign(hash, secret) };
}

const DEFAULT_HORIZON: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(STELLAR_CHAINS).map(([id, c]) => [id, c.horizon]));

/** The ledger, through a Horizon server. The public ones are the Stellar Development Foundation's. */
export function horizon(servers: Readonly<Record<string, string>> = DEFAULT_HORIZON): StellarNetwork & {
  /** For keyMayActForAccount, stellarVerified({ account }) and buildPayment. null when the account does not exist. */
  account(address: string, chain: string): Promise<(LedgerAccount & { sequence: string }) | null>;
} {
  const at = (chain: string, path: string) => {
    const base = servers[chain];
    if (!base) throw new TypeError(`no Horizon server for ${chain}`);
    return `${base.replace(/\/$/, "")}${path}`;
  };
  return {
    // Horizon answers once the transaction is in a ledger, or when the network has refused it.
    async submit(chain, xdr) {
      const r = await fetch(at(chain, "/transactions"), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ tx: xdr }) });
      if (r.status >= 500) throw new Error(`Horizon did not answer (${r.status})`);
      const body = (await r.json()) as { successful?: boolean };
      return { accepted: r.ok && body.successful !== false };
    },
    async account(address, chain) {
      const r = await fetch(at(chain, `/accounts/${encodeURIComponent(address)}`));
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`Horizon did not answer (${r.status})`);
      return (await r.json()) as LedgerAccount & { sequence: string };
    },
  };
}
