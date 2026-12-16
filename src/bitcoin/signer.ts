// Reference signer and network adapter for Bitcoin. keySigner keeps a private key in memory and is for demos and tests: a real wallet
// decides its own key story and implements BitcoinSigner itself. Optional peer dependency: @scure/btc-signer.

import { p2sh, p2tr, p2wpkh } from "@scure/btc-signer";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { BITCOIN, BITCOIN_CHAINS, BITCOIN_SIGNET, BITCOIN_TESTNET4, fromHex, toHex } from "./address.js";
import type { BitcoinNetwork, BitcoinSigner, Coin } from "./wallet.js";

/** "segwit" gives bc1q..., "taproot" bc1p..., and "nested" the 3... that older services need. */
export type AddressKind = "segwit" | "taproot" | "nested";

export function keySigner(privateKey: string, chains: string[] = [BITCOIN_TESTNET4], kind: AddressKind = "segwit"): BitcoinSigner {
  const key = fromHex(privateKey.replace(/^0x/, ""));
  if (key?.length !== 32) throw new TypeError("a private key is 32 bytes of hex");
  if (chains.length > 1 && chains.includes(BITCOIN)) throw new TypeError("one key for bitcoin and for a test network: what it signs for one is good on the other. Give test networks a key of their own");
  const publicKey = secp256k1.getPublicKey(key);
  const N = secp256k1.Point.Fn.ORDER;
  /** BIP-341: the key that signs for a taproot address with no scripts. */
  const tweaked = (): Uint8Array => {
    const x = publicKey.subarray(1);
    const even = publicKey[0] === 2;
    const d = BigInt("0x" + toHex(key));
    const t = BigInt("0x" + toHex(schnorr.utils.taggedHash("TapTweak", x)));
    return fromHex((((even ? d : N - d) + t) % N).toString(16).padStart(64, "0"))!;
  };
  return {
    chains,
    async getAccount(chain) {
      const { network } = BITCOIN_CHAINS[chain]!;
      const { address } = kind === "taproot" ? p2tr(publicKey.subarray(1), undefined, network) : kind === "nested" ? p2sh(p2wpkh(publicKey, network), network) : p2wpkh(publicKey, network);
      return { address: address!, publicKey: toHex(publicKey) };
    },
    sign: async (hash, algorithm) => (algorithm === "schnorr" ? schnorr.sign(hash, tweaked()) : secp256k1.sign(hash, key, { prehash: false })),
  };
}

/** Public Esplora servers, run by mempool.space. A wallet with users runs its own: whoever answers learns which addresses belong together. */
export const DEFAULT_ESPLORA: Readonly<Record<string, string>> = {
  [BITCOIN]: "https://mempool.space/api",
  [BITCOIN_TESTNET4]: "https://mempool.space/testnet4/api",
  [BITCOIN_SIGNET]: "https://mempool.space/signet/api",
};

/** A network over the Esplora API, which mempool.space, blockstream.info and many private servers speak. */
export function esploraNetwork(servers: Readonly<Record<string, string>> = DEFAULT_ESPLORA): BitcoinNetwork {
  const call = async (chain: string, path: string, init?: RequestInit): Promise<Response> => {
    const base = servers[chain];
    if (!base) throw new TypeError(`no server for ${chain}`);
    const r = await fetch(base.replace(/\/$/, "") + path, { ...init, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`the server did not answer (${r.status})`);
    return r;
  };
  return {
    async coins(chain, address): Promise<Coin[]> {
      const list = (await (await call(chain, `/address/${address}/utxo`)).json()) as { txid: string; vout: number; value: number; status?: { confirmed?: boolean } }[];
      return list.filter((c) => c.status?.confirmed).map((c) => ({ txid: c.txid, vout: c.vout, value: BigInt(c.value) }));
    },
    async feeRate(chain) {
      const rates = (await (await call(chain, "/fee-estimates")).json()) as Record<string, number>;
      return rates["3"] ?? rates["6"] ?? 1; // for a block or three from now; a quiet test network may have no estimate
    },
    transaction: async (chain, txid) => (await (await call(chain, `/tx/${txid}/hex`)).text()).trim(),
    async submit(chain, tx) {
      const txid = await (await call(chain, "/tx", { method: "POST", body: tx })).text();
      return { accepted: /^[0-9a-f]{64}$/.test(txid.trim()) };
    },
  };
}
