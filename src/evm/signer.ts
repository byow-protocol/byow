// Reference signer and network adapter for EVM chains. keySigner keeps a private key in memory and is for demos and tests:
// a real wallet decides its own key story (passkey-derived, hardware, secure enclave) and implements EvmSigner itself.

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { ByowError } from "../protocol.js";
import { checksumAddress, concat, fromHex, isHex, keccak, parseQuantity, toHex } from "./encoding.js";
import { EVM_CHAINS } from "./profile.js";
import { rpcFor, sendRaw, type RpcSource } from "./rpc.js";
import type { EvmFill, EvmNetwork, EvmSigner } from "./wallet.js";

/** The address of a 32-byte private key (0x-prefixed hex). */
export function keyAddress(privateKey: string): string {
  return checksumAddress(toHex(keccak(secp256k1.getPublicKey(fromHex(privateKey), false).subarray(1)).subarray(12)));
}

export function keySigner(privateKey: string, chains: string[] = ["eip155:1449000"]): EvmSigner {
  const key = fromHex(privateKey);
  const address = keyAddress(privateKey);
  return {
    chains,
    getAccount: async () => ({ address }),
    sign: async (hash) => {
      const s = secp256k1.sign(hash, key, { prehash: false, format: "recovered" }); // parity, r, s
      return toHex(concat(s.subarray(1), Uint8Array.of(27 + s[0]!)));
    },
  };
}

/** The endpoints published by the operators of the chains in EVM_CHAINS that have one: the XRPL EVM, Flare and Songbird. */
export const DEFAULT_RPC: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(EVM_CHAINS).flatMap(([id, c]) => (c.rpc ? [[id, c.rpc]] : [])));

const num = (v: unknown): bigint => {
  const n = parseQuantity(v);
  if (n === null) throw new Error("the node answered with something that is not a number");
  return n;
};

/** ABI text: a string, or the bytes32 some old tokens use. */
function abiText(v: unknown): string | null {
  if (!isHex(v)) return null;
  const b = fromHex(v);
  const size = b.length >= 64 ? Number(BigInt(toHex(b.subarray(32, 64)))) : 0;
  const text = b.length === 32 ? b : b.length >= 64 && size <= b.length - 64 ? b.subarray(64, 64 + size) : null;
  return text && new TextDecoder().decode(text).replace(/\0+$/, "");
}

/**
 * A network over JSON-RPC. Fees leave room for a person to take a minute: the maximum is twice the current base fee plus
 * the tip, and what is not needed is not paid.
 */
export function rpcNetwork(rpc: RpcSource = DEFAULT_RPC): EvmNetwork {
  const askFor = (chain: string) => {
    const ask = rpcFor(rpc, chain);
    if (!ask) throw new ByowError("unsupported_chain", `No rpc configured for ${chain}.`);
    return ask;
  };
  return {
    async fill(chain, tx): Promise<EvmFill> {
      const ask = askFor(chain);
      const call = Object.fromEntries(Object.entries(tx).filter(([k, v]) => v !== undefined && ["from", "to", "value", "data", "accessList"].includes(k)));
      const [nonce, gas, block] = await Promise.all([ask("eth_getTransactionCount", [tx.from, "pending"]), tx.gas ?? ask("eth_estimateGas", [call]), ask("eth_getBlockByNumber", ["latest", false])]);
      const limit = num(gas);
      const fill = { nonce: num(nonce), gas: tx.gas === undefined && limit > 21_000n ? (limit * 6n) / 5n : limit }; // state can move between now and then
      const base = (block as { baseFeePerGas?: unknown } | null)?.baseFeePerGas;
      // A transaction of the older kinds pays all of its gas price, so it gets today's and not a maximum.
      if (base === undefined || base === null || tx.type === "0x0" || tx.type === "0x1") return { ...fill, gasPrice: num(await ask("eth_gasPrice", [])) };
      const tip = await ask("eth_maxPriorityFeePerGas", []).then(num, () => 1_000_000_000n); // not every node has the method
      return { ...fill, maxFeePerGas: num(base) * 2n + tip, maxPriorityFeePerGas: tip };
    },
    async submit(chain, raw) {
      await sendRaw(askFor(chain), raw);
      return { accepted: true };
    },
    async token(chain, address) {
      const ask = askFor(chain);
      const read = (data: string) => ask("eth_call", [{ to: address, data }, "latest"]);
      const [symbol, decimals] = await Promise.all([read("0x95d89b41"), read("0x313ce567")]);
      const name = abiText(symbol);
      return name === null || !isHex(decimals) || decimals.length !== 66 ? null : { symbol: name, decimals: Number(BigInt(decimals)) };
    },
  };
}
