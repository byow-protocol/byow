// Bitcoin addresses and networks. Optional peer dependency: @scure/btc-signer (audited), which reads and writes them.

import { Address, NETWORK, OutScript, TEST_NETWORK } from "@scure/btc-signer";

type Network = typeof NETWORK;

export const BITCOIN = "bip122:000000000019d6689c085ae165831e93";
export const BITCOIN_TESTNET4 = "bip122:00000000da84f2bafbbc53dee25a72ae";
export const BITCOIN_SIGNET = "bip122:00000008819873e925422c1ff0f99f7c";

export interface BitcoinChain {
  name: string;
  coin: string;
  network: Network;
}
/** A chain is named by the first 32 digits of its first block's hash (CAIP-2). The test networks share one kind of address. */
export const BITCOIN_CHAINS: Readonly<Record<string, BitcoinChain>> = {
  [BITCOIN]: { name: "Bitcoin", coin: "BTC", network: NETWORK },
  [BITCOIN_TESTNET4]: { name: "Bitcoin Testnet4", coin: "tBTC", network: TEST_NETWORK },
  [BITCOIN_SIGNET]: { name: "Bitcoin Signet", coin: "sBTC", network: TEST_NETWORK },
  "bip122:000000000933ea01ad0ee984209779ba": { name: "Bitcoin Testnet3", coin: "tBTC", network: TEST_NETWORK },
  "bip122:0f9188f13cb7b2c71f2a335e3a4fc328": { name: "Bitcoin Regtest", coin: "rBTC", network: { ...TEST_NETWORK, bech32: "bcrt" } },
};

/** What a payment to an address has to satisfy: a key (its hash, or the taproot key itself), or a script (its hash). */
export type Lock = { type: "wpkh" | "pkh" | "sh" | "wsh"; hash: Uint8Array } | { type: "tr"; pubkey: Uint8Array };

export interface ParsedAddress {
  /** The address in its one canonical spelling. */
  address: string;
  script: Uint8Array;
  lock: Lock;
}

/** null for anything that is not an address on this chain: the wrong network's included. */
export function parseAddress(v: unknown, chain: string): ParsedAddress | null {
  const c = Object.hasOwn(BITCOIN_CHAINS, chain) ? BITCOIN_CHAINS[chain] : undefined;
  if (!c || typeof v !== "string" || v.length > 100) return null;
  try {
    const coder = Address(c.network);
    const lock = coder.decode(v);
    const address = coder.encode(lock);
    // QR codes write bech32 in capitals. Anything else that does not come back as it was is not an address.
    if (address !== v && address.toUpperCase() !== v) return null;
    return { address, script: OutScript.encode(lock as Parameters<typeof OutScript.encode>[0]), lock: lock as Lock };
  } catch {
    return null;
  }
}

const LOCKS = ["wpkh", "pkh", "sh", "wsh", "tr"];

/**
 * What a script takes to spend, or null when it is none of the kinds that have an address, byte for byte. A script can be written so that it reads
 * like a payment to somebody's key and is one that anybody can take, so it has to come back exactly as it was.
 */
export function scriptLock(script: Uint8Array): Lock | null {
  try {
    const lock = OutScript.decode(script);
    return LOCKS.includes(lock.type) && sameBytes(OutScript.encode(lock), script) ? (lock as Lock) : null;
  } catch {
    return null;
  }
}

/** The address a script pays, or null when no address describes it. */
export function scriptAddress(script: Uint8Array, chain: string): string | null {
  const lock = scriptLock(script);
  try {
    return lock && Address(BITCOIN_CHAINS[chain]!.network).encode(lock as never);
  } catch {
    return null;
  }
}

export const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
export const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export function fromHex(s: unknown): Uint8Array | null {
  if (typeof s !== "string" || s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) return null;
  return Uint8Array.from({ length: s.length / 2 }, (_, i) => parseInt(s.slice(i * 2, i * 2 + 2), 16));
}
