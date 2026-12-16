// What the EVM tests share: published keys that hold nothing, a wallet built on the kit, and a chain that answers from memory.
import { createWalletCore, type Review, type SignView, type WalletCore } from "../../src/wallet/index.js";
import { ByowError } from "../../src/protocol.js";
import type { CallSpec, Carrier } from "../../src/site/wallet.js";
import { keyAddress, keySigner } from "../../src/evm/signer.js";
import { evmHandlers, type EvmNetwork, type EvmSigner, type EvmWalletOptions } from "../../src/evm/wallet.js";

export const KEY = "0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318"; // published in the web3.js docs
export const OTHER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // every local test chain's first account
export const ME = keyAddress(KEY);
export const OTHER = keyAddress(OTHER_KEY);
export const SHOP = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
export const TOKEN = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
export const SITE = "https://site.example";
export const CHAIN = "eip155:1449000";
export const NONCE = "nonce0123456789abcdef";

export const network: EvmNetwork = { fill: async () => ({ nonce: 7n, gas: 21_000n, maxFeePerGas: 1_400_000_000n, maxPriorityFeePerGas: 200_000_000n }) };

/** A wallet on the kit that approves everything and remembers what it showed. */
export function evmWallet(o: Partial<EvmWalletOptions> & { approve?: boolean; chains?: string[] } = {}) {
  const shown: SignView[] = [];
  const chains = o.chains ?? [CHAIN, "eip155:14", "eip155:1"];
  const review: Review = { connect: async () => o.approve ?? true, sign: async (v) => (shown.push(v), o.approve ?? true) };
  const core = createWalletCore({ info: { name: "EVM Wallet", chains }, ...evmHandlers({ signer: keySigner(KEY, chains), network, review, ...o }) });
  return { core, shown };
}
export const signerWith = (over: Partial<EvmSigner>): EvmSigner => ({ ...keySigner(KEY, [CHAIN]), ...over });

/** Straight into a wallet core, as a page carrier would be, keeping what was sent. */
export function direct(core: WalletCore, origin = SITE, sent: any[] = []): Carrier {
  return {
    kind: "page",
    async call(spec: CallSpec) {
      const req = spec.choose(core.manifest);
      sent.push(req);
      const out = await core.handle({ jsonrpc: "2.0", id: "r1", ...req }, { origin, originProof: "browser", carrier: "page" });
      const res = out.response as { result?: unknown; error?: { message: string; data?: unknown } };
      if (res.error) throw new ByowError(out.code!, res.error.message, res.error.data);
      return { result: res.result, info: { carrier: "page", origin: null, manifest: core.manifest } };
    },
  };
}
export async function ask(core: WalletCore, method: string, params: unknown, asker: object = {}): Promise<any> {
  return (await core.handle({ jsonrpc: "2.0", id: "q", method, params }, { origin: SITE, originProof: "browser", carrier: "page", ...asker } as never)).response;
}

/** A node that answers from `answers` (a value, or a function of the params) and records every call. */
export function chainOf(id: string, answers: Record<string, unknown | ((params: any[]) => unknown)> = {}) {
  const calls: { method: string; params: any[] }[] = [];
  return {
    calls,
    request: async ({ method, params = [] }: { method: string; params?: any }) => {
      calls.push({ method, params });
      if (method === "eth_chainId" && !("eth_chainId" in answers)) return "0x" + BigInt(id.slice(7)).toString(16);
      if (!(method in answers)) throw new Error(`the test chain has no answer for ${method}`);
      const a = answers[method];
      return typeof a === "function" ? a(params) : a;
    },
  };
}
