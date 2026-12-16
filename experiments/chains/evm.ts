// The EVM family on a real chain. KEY=<a funded throwaway key> node experiments/chains/run.mjs evm [chain] [rpc]
// Default: the XRPL EVM testnet, where fund-xrpl-evm.ts gets a key some XRP.
import { concat, createPublicClient, createWalletClient, custom, defineChain, http, pad, parseEther, type Hex } from "viem";
import { eip1193Provider } from "../../src/evm/provider.js";
import { EVM_CHAINS, tokenTransfer } from "../../src/evm/profile.js";
import { keySigner, rpcNetwork } from "../../src/evm/signer.js";
import { checkPayment, checkSignedTx, evmVerified, type PaymentCheck } from "../../src/evm/verify.js";
import { evmHandlers, type EvmSigner } from "../../src/evm/wallet.js";
import { ByowWallet, newChallenge, verifyAccount } from "../../src/index.js";
import { createWalletCore } from "../../src/wallet/index.js";
import { direct } from "../../test/support/evm.js";
import { TEST_ACCOUNT, TEST_TOKEN } from "./contracts.js";

const [CHAIN = "eip155:1449000", RPC = EVM_CHAINS[CHAIN]?.rpc ?? ""] = process.argv.slice(2);
const KEY = process.env.KEY;
if (!KEY || !RPC) throw new Error("set KEY to the private key of a funded throwaway account, and give an rpc for a chain this repo does not know");
const SITE = "https://site.example";
const SHOP = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"; // an address from EIP-55

const signer = keySigner(KEY, [CHAIN]);
const network = rpcNetwork(RPC);
const wallet = (s: EvmSigner = signer) =>
  createWalletCore({
    info: { name: "Live", chains: [CHAIN] },
    ...evmHandlers({ signer: s, network, review: { connect: async () => true, sign: async (v) => (console.log("   the user reads:", [...v.rows.map((r) => `${r.label}: ${r.value.slice(0, 60)}`), `Fee: ${v.fee}`].join(" | ")), true) } }),
  });
const profile = evmVerified({ origin: SITE, rpc: RPC });
const site = (core = wallet()) => new ByowWallet(direct(core, SITE), { profiles: [profile] });
const chain = createPublicClient({ transport: http(RPC) });
const settled = async (check: () => Promise<PaymentCheck>): Promise<PaymentCheck> => {
  for (let i = 0; i < 40; i++) {
    const r = await check().catch((e: Error) => console.log("   (the node could not be asked:", e.message + ")")); // which is not a no
    if (r && (r.ok || !r.pending)) return r;
    await new Promise((done) => setTimeout(done, 1500));
  }
  throw new Error("no answer in a minute");
};

const challenge = newChallenge();
const me = await site().connect({ chains: [CHAIN], challenge });
console.log("sign-in", me.address, (await verifyAccount(me, { profiles: [profile], chains: [CHAIN], challenge })).ok);

console.log("1. a payment in the chain's coin");
const amount = parseEther("0.01");
const pay = await site().request("eth_sendTransaction", { chain: CHAIN, account: me.address, tx: { to: SHOP, value: amount } });
console.log("  ", pay.hash, "submitted", pay.submitted, "verified", pay.verified);
const want = { chain: CHAIN, rpc: RPC, from: me.address, to: SHOP, amount };
console.log("   the chain says", await settled(() => checkPayment(pay.hash, want)));
for (const wrong of [{ amount: 1n }, { from: SHOP }, { to: me.address }]) console.log("   the same hash for another invoice:", (await checkPayment(pay.hash, { ...want, ...wrong })).ok);

console.log("2. a token, created and then paid with");
const made = await site().request("eth_sendTransaction", { chain: CHAIN, tx: { data: TEST_TOKEN } });
const token = (await chain.waitForTransactionReceipt({ hash: made.hash as Hex })).contractAddress!;
const sent = await site().request("eth_sendTransaction", { chain: CHAIN, tx: tokenTransfer(token, SHOP, 12_500_000n) });
console.log("  ", token, sent.hash, "the chain says", await settled(() => checkPayment(sent.hash, { ...want, token, amount: 12_500_000n })));

console.log("3. a smart account that exists: its owner signs, its contract answers");
const deployed = await site().request("eth_sendTransaction", { chain: CHAIN, tx: { data: concat([TEST_ACCOUNT, pad(me.address as Hex)]) } });
const contract = (await chain.waitForTransactionReceipt({ hash: deployed.hash as Hex, confirmations: 3 })).contractAddress!; // several nodes answer at this URL, and not all of them know at once
const again = newChallenge();
const smart = await site(wallet({ ...signer, getAccount: async () => ({ address: contract, contract: true }) })).connect({ chains: [CHAIN], challenge: again });
const judge = async (p: typeof profile) => (await verifyAccount(smart, { profiles: [p], chains: [CHAIN], challenge: again })).ok;
console.log("  ", contract, "sign-in", await judge(profile), "and with nobody to ask", await judge(evmVerified({ origin: SITE })));

console.log("4. an app written for viem, through the EIP-1193 provider");
const provider = eip1193Provider(site(), { chains: { [CHAIN]: RPC } });
const viemChain = defineChain({ id: Number(CHAIN.slice(7)), name: CHAIN, nativeCurrency: { name: "Coin", symbol: "COIN", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const app = createWalletClient({ chain: viemChain, transport: custom(provider) });
const [account] = await app.requestAddresses();
const hash = await app.sendTransaction({ account: account!, to: SHOP, value: 1n });
const receipt = await createPublicClient({ chain: viemChain, transport: custom(provider) }).waitForTransactionReceipt({ hash });
console.log("  ", hash, receipt.status, "in block", receipt.blockNumber);

console.log("5. the older kind of transaction (type 0), and the same one submitted twice");
const old = await site().request("eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP, value: 2n, gasPrice: await chain.getGasPrice() } });
console.log("  ", old.hash, (await chain.waitForTransactionReceipt({ hash: old.hash as Hex })).status, checkSignedTx({ to: SHOP, value: "0x2" }, old.raw!, { chain: CHAIN, account: me.address }).ok, "| again:", await network.submit!(CHAIN, old.raw!));
