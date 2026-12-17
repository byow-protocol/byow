// A wallet's window can be closed while the network is still thinking about a payment. What is signed by then is said before anything is
// handed over, so that the site hears of it and not of a "no" (SPEC 7.7). Every family does this for itself, so every family is asked here.
// How the word gets out of a closing window is in window-carrier.test.ts and wallet-server.test.ts, and in real browsers in e2e/closing.e2e.ts.
import { Transaction } from "@scure/btc-signer";
import { describe, expect, it, vi } from "vitest";
import { Wallet } from "xrpl";
import { toBase64 } from "../src/base64.js";
import { parseAddress } from "../src/bitcoin/address.js";
import { BITCOIN_CHAINS, BITCOIN_TESTNET4 } from "../src/bitcoin/profile.js";
import { keySigner as bitcoinSigner } from "../src/bitcoin/signer.js";
import { bitcoinHandlers } from "../src/bitcoin/wallet.js";
import { keySigner as evmSigner } from "../src/evm/signer.js";
import { evmHandlers } from "../src/evm/wallet.js";
import { seedSigner as stellarSigner } from "../src/stellar/signer.js";
import { stellarHandlers } from "../src/stellar/wallet.js";
import { combine, createWalletCore, type Review } from "../src/wallet/index.js";
import { seedSigner as xrplSigner } from "../src/xrpl/signer.js";
import { xrplHandlers } from "../src/xrpl/wallet.js";
import fixtures from "./fixtures/stellar.json" with { type: "json" };
import { CHAIN as EVM, KEY, SHOP, SITE, evmWallet, signerWith } from "./support/evm.js";

const review: Review = { connect: async () => true, sign: async () => true };
const coins = bitcoinSigner(KEY.slice(2), [BITCOIN_TESTNET4]);
const me = (await coins.getAccount(BITCOIN_TESTNET4)).address;
type Submit = (chain: string, signed: string) => Promise<{ accepted: boolean }>;

/** One wallet for all four families. With no `submit`, it is one that only signs. */
const wallet = (submit?: Submit) => {
  const sends = submit ? { submit } : {};
  return createWalletCore({
    info: { name: "Four" },
    ...combine(
      xrplHandlers({ signer: xrplSigner(Wallet.fromEntropy(new Uint8Array(16).fill(7)).seed!, ["xrpl:1"]), network: { fill: async () => ({ Fee: "12", Sequence: 7, LastLedgerSequence: 4_000_100, ledgerIndex: 4_000_000 }), ...sends }, review }),
      evmHandlers({ signer: evmSigner(KEY, [EVM]), network: { fill: async () => ({ nonce: 7n, gas: 21_000n, maxFeePerGas: 1_400_000_000n, maxPriorityFeePerGas: 200_000_000n }), ...sends }, review }),
      stellarHandlers({ signer: stellarSigner(fixtures.keys.me.seed, ["stellar:testnet"]), ...(submit ? { network: { submit } } : {}), review }),
      bitcoinHandlers({ signer: coins, network: { coins: async () => [{ txid: "aa".repeat(32), vout: 0, value: 100_000n }], feeRate: async () => 2, transaction: async () => "", ...sends }, review }),
    ),
  });
};
const psbt = (() => {
  const tx = new Transaction();
  tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: parseAddress(me, BITCOIN_TESTNET4)!.script, amount: 60_000n } });
  tx.addOutputAddress(me, 59_000n, BITCOIN_CHAINS[BITCOIN_TESTNET4]!.network);
  return toBase64(tx.toPSBT());
})();
const requests: [string, Record<string, unknown>][] = [
  ["xrpl_signTransaction", { chain: "xrpl:1", tx_json: { TransactionType: "Payment", Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", Amount: "1000000" } }],
  ["eth_sendTransaction", { chain: EVM, tx: { to: SHOP, value: "0x1" } }],
  ["stellar_signTransaction", { chain: "stellar:testnet", xdr: fixtures.cases.find((c) => c.name === "payment")!.xdr }],
  ["bip122_sendTransfer", { chain: BITCOIN_TESTNET4, recipients: [{ address: me, amount: "20000" }] }],
  ["bip122_signPsbt", { chain: BITCOIN_TESTNET4, psbt }],
];

/** Puts one request to a wallet, and writes down what it says early. */
const ask = (core: ReturnType<typeof wallet>, method: string, params: Record<string, unknown>, said: unknown[] = []) =>
  core.handle({ jsonrpc: "2.0", id: "r1", method, params }, { origin: SITE, originProof: "browser", carrier: "window", onSigned: (r) => said.push(structuredClone(r)) });

describe("what a wallet has to say if its window closes while a payment is on its way", () => {
  it.each(requests)("%s: the same as if the network had never answered, and before it is asked", async (method, params) => {
    const said: unknown[] = [];
    void ask(wallet(async () => (said.push("handed over"), new Promise(() => {}))), method, params, said);
    await vi.waitFor(() => expect(said).toContain("handed over"));
    const { response } = await ask(wallet(async () => { throw new Error("down"); }), method, params);
    expect(response).toMatchObject({ result: { submitted: false } });
    expect(said).toEqual([response, "handed over"]);
  });

  it("nothing early from a wallet that only signs, or is asked to: its answer is there at once", async () => {
    for (const [method, params] of requests) {
      const said: unknown[] = [];
      expect((await ask(wallet(), method, params, said)).code, method).toBeUndefined();
      if (!/^(eth|bip122)_send/.test(method)) expect((await ask(wallet(async () => ({ accepted: true })), method, { ...params, submit: false }, said)).code, method).toBeUndefined();
      expect(said, method).toEqual([]);
    }
  });

  it("a smart account cannot say what it sent, so it says that it cannot: never nothing, which would be a no", async () => {
    const said: unknown[] = [];
    const signer = signerWith({ getAccount: async () => ({ address: SHOP, contract: true }), send: async () => (said.push("handed over"), new Promise(() => {})) });
    void ask(evmWallet({ signer, chains: [EVM] }).core, "eth_sendTransaction", { chain: EVM, tx: { to: SHOP, value: "0x1" } }, said);
    await vi.waitFor(() => expect(said).toContain("handed over"));
    expect(said).toEqual([{ jsonrpc: "2.0", id: "r1", error: { code: -32603, message: expect.any(String) } }, "handed over"]);
  });
});
