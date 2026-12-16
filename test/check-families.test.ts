// The checker's questions have to be good ones. A malformed request is refused too, so a rule that expects a refusal would pass a wallet
// for the wrong reason. Here each question is put to a wallet on the kit in a way that it has to say yes to.
import { describe, expect, it } from "vitest";
import { FAMILIES } from "../check/families.js";
import { BITCOIN, BITCOIN_TESTNET4, bitcoin } from "../src/bitcoin/profile.js";
import { keySigner as bitcoinSigner } from "../src/bitcoin/signer.js";
import { bitcoinHandlers } from "../src/bitcoin/wallet.js";
import { evm } from "../src/evm/profile.js";
import { keySigner as evmSigner } from "../src/evm/signer.js";
import { evmHandlers } from "../src/evm/wallet.js";
import { stellar } from "../src/stellar/profile.js";
import { encodeSeed, seedSigner as stellarSigner } from "../src/stellar/signer.js";
import { stellarHandlers } from "../src/stellar/wallet.js";
import { combine, createWalletCore } from "../src/wallet/index.js";
import { xrpl } from "../src/xrpl/profile.js";
import { seedSigner as xrplSigner } from "../src/xrpl/signer.js";
import { xrplHandlers } from "../src/xrpl/wallet.js";
import { KEY, ask, network } from "./support/evm.js";

const CHAINS: Record<string, string[]> = { xrpl: ["xrpl:0", "xrpl:1"], eip155: ["eip155:1", "eip155:1449000"], stellar: ["stellar:pubnet", "stellar:testnet"], bip122: [BITCOIN, BITCOIN_TESTNET4, "bip122:0f9188f13cb7b2c71f2a335e3a4fc328"] };
const PROFILES = [xrpl, evm, stellar, bitcoin];
const all = Object.values(CHAINS).flat();
const review = { connect: async () => true, sign: async () => true };
const wallet = createWalletCore({
  info: { name: "Yes", chains: all },
  ...combine(
    xrplHandlers({ signer: xrplSigner("sEdTM1uX8pu2do5XvTnutH6HsouMaM2", CHAINS.xrpl), network: { fill: async () => ({ Fee: "12", Sequence: 1, LastLedgerSequence: 5000, ledgerIndex: 4900 }) }, review }),
    evmHandlers({ signer: evmSigner(KEY, CHAINS.eip155), network, review }),
    stellarHandlers({ signer: stellarSigner(encodeSeed(new Uint8Array(32).fill(7)), CHAINS.stellar), review }),
    bitcoinHandlers({ signer: bitcoinSigner(KEY, CHAINS.bip122), network: { coins: async () => [{ txid: "aa".repeat(32), vout: 0, value: 100_000n }], feeRate: async () => 2 }, review }),
  ),
});

it("covers every family this repo defines, and every method that signs but the one it explains", () => {
  expect(FAMILIES.map((f) => f.family)).toEqual(PROFILES.map((p) => p.family));
  for (const [i, f] of FAMILIES.entries()) {
    const asked = [f.connect, ...f.signs.map((s) => s.method)];
    expect(PROFILES[i]!.methods.filter((m) => !asked.includes(m)), f.family).toEqual(f.family === "bip122" ? ["bip122_signPsbt"] : []);
  }
});

describe.each(FAMILIES.map((f) => [f.family, f] as const))("%s", (family, f) => {
  it("what it asks a wallet to sign is something a wallet signs, on every network", async () => {
    for (const chain of CHAINS[family]!) {
      for (const s of f.signs) {
        const r = await ask(wallet, s.method, s.params(chain));
        expect(r.error, `${s.method} on ${chain}`).toBeUndefined();
      }
    }
  });

  if (f.foreignSignIn) {
    it("the sign-in for another site is a perfectly good one: the site it names gets it signed, and nobody else", async () => {
      const { method, params } = f.foreignSignIn!;
      for (const chain of CHAINS[family]!) {
        expect((await ask(wallet, method, params(chain), { origin: "https://other-site.example" })).error, chain).toBeUndefined();
        expect((await ask(wallet, method, params(chain), { origin: "http://127.0.0.1:5000" })).error.code, chain).toBe(-32602);
      }
    });
  }

  it("judges a sign-in: the right one passes, and one for another site, nonce, chain or account does not", async () => {
    const [chain, elsewhere] = CHAINS[family]! as [string, string];
    const challenge = "nonce0123456789abcdef";
    const { result } = await ask(wallet, f.connect, { chain, challenge });
    const want = { origin: "https://site.example", chain, challenge };
    expect(await f.verify(result, want)).toEqual({ address: result.address });
    const other = (await ask(wallet, f.connect, { chain: elsewhere, challenge })).result;
    for (const [bad, w] of [
      [result, { ...want, origin: "https://other-site.example" }],
      [result, { ...want, challenge: "anothernonce0123" }],
      [other, want],
      [{ ...result, proof: undefined }, want],
      [{ ...result, address: "r9cZA1mLK5R5Am25ArfXFmqgNwjZgnfk59" }, want],
      [null, want],
    ] as const) {
      expect(await f.verify(bad, w)).toHaveProperty("reason");
    }
  });
});
