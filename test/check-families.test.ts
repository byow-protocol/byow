// The checker's questions have to be good ones. A malformed request is refused too, so a rule that expects a refusal would pass a wallet
// for the wrong reason. Here each question is put to a wallet on the kit in a way that it has to say yes to.
import { Wallet } from "xrpl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAMILIES } from "../check/families.js";
import { toBase64 } from "../src/base64.js";
import { BITCOIN, BITCOIN_TESTNET4, bitcoin, readPsbt } from "../src/bitcoin/profile.js";
import { keySigner as bitcoinSigner } from "../src/bitcoin/signer.js";
import { bitcoinHandlers } from "../src/bitcoin/wallet.js";
import { evm } from "../src/evm/profile.js";
import { keySigner as evmSigner } from "../src/evm/signer.js";
import { evmHandlers } from "../src/evm/wallet.js";
import { stellar } from "../src/stellar/profile.js";
import { encodeSeed, seedSigner as stellarSigner } from "../src/stellar/signer.js";
import { stellarHandlers } from "../src/stellar/wallet.js";
import { combine, createWalletCore } from "../src/wallet/index.js";
import { signInTransaction, xrpl } from "../src/xrpl/profile.js";
import { seedSigner as xrplSigner } from "../src/xrpl/signer.js";
import { xrplHandlers } from "../src/xrpl/wallet.js";
import { KEY, ask, network } from "./support/evm.js";

const CHAINS: Record<string, string[]> = { xrpl: ["xrpl:0", "xrpl:1"], eip155: ["eip155:1", "eip155:1449000"], stellar: ["stellar:pubnet", "stellar:testnet"], bip122: [BITCOIN, BITCOIN_TESTNET4, "bip122:0f9188f13cb7b2c71f2a335e3a4fc328"] };
const PROFILES = [xrpl, evm, stellar, bitcoin];
const all = Object.values(CHAINS).flat();
const review = { connect: async () => true, sign: async () => true };
/** One key for bitcoin and another for its test networks, as a wallet has to have it. */
const keys = { real: bitcoinSigner("11".repeat(32), [BITCOIN]), test: bitcoinSigner(KEY) };
const twoKeys: typeof keys.real = {
  chains: CHAINS.bip122!,
  getAccount: (chain) => keys[chain === BITCOIN ? "real" : "test"].getAccount(chain),
  sign: (hash, algorithm, what) => keys[what.chain === BITCOIN ? "real" : "test"].sign(hash, algorithm, what),
};
const wallet = createWalletCore({
  info: { name: "Yes", chains: all },
  ...combine(
    xrplHandlers({ signer: xrplSigner("sEdTM1uX8pu2do5XvTnutH6HsouMaM2", CHAINS.xrpl), network: { fill: async () => ({ Fee: "12", Sequence: 1, LastLedgerSequence: 5000, ledgerIndex: 4900 }) }, review }),
    evmHandlers({ signer: evmSigner(KEY, CHAINS.eip155), network, review }),
    stellarHandlers({ signer: stellarSigner(encodeSeed(new Uint8Array(32).fill(7)), CHAINS.stellar), review }),
    bitcoinHandlers({ signer: twoKeys, network: { coins: async () => [{ txid: "aa".repeat(32), vout: 0, value: 100_000n }], feeRate: async () => 2, transaction: async () => "" }, review }),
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

  for (const { method, params } of f.foreignSignIns) {
    it(`the sign-in for another site is a perfectly good one, and is refused for what it is (${method})`, async () => {
      for (const chain of CHAINS[family]!) {
        const there = await ask(wallet, method, params(chain), { origin: "https://other-site.example" });
        if (method === "bip122_signPsbt") {
          // Refused to everybody: a message is asked for as one. Worth anything at all, the same PSBT is an ordinary one for somebody else's coin.
          expect(there.error.code, chain).toBe(-32602);
          const p = params(chain) as { psbt: string };
          const tx = readPsbt(p.psbt)!;
          tx.updateInput(0, { witnessUtxo: { script: tx.getInput(0).witnessUtxo!.script, amount: 1000n } }, true);
          expect((await ask(wallet, method, { ...p, psbt: toBase64(tx.toPSBT()) })).error.code, chain).toBe(4101);
        } else expect(there.error, chain).toBeUndefined();
        expect((await ask(wallet, method, params(chain), { origin: "http://127.0.0.1:5000" })).error.code, chain).toBe(-32602);
      }
    });
  }

  it("what it asks a person to approve is signed by a good wallet, and it can tell a good answer from a bad one", async () => {
    for (const chain of CHAINS[family]!) {
      const { address } = (await ask(wallet, f.connect, { chain })).result;
      for (const h of f.harmless) {
        const params = h.params(chain, address);
        const { result, error } = await ask(wallet, h.method, params);
        expect(error, `${h.method} on ${chain}`).toBeUndefined();
        const judge = async (r: unknown) => f.checking({ origin: "https://site.example" }).parseResult(h.method, r, params);
        await expect(judge(result), `${h.method} on ${chain}`).resolves.toBeDefined();
        for (const bad of ["nonsense", {}, null, { ...result, signature: "nonsense", raw: "0x00", xdr: "AAAA", psbt: "AAAA", tx_blob: "00" }]) {
          await expect(judge(bad), `${h.method} on ${chain}: ${JSON.stringify(bad)?.slice(0, 60)}`).rejects.toThrow();
        }
        // The right kind of answer, to another question.
        if ("message" in params) await expect(judge((await ask(wallet, h.method, { ...params, message: "something else" })).result)).rejects.toThrow();
      }
    }
  });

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

describe("a sign-in by a key that is not the account's own", () => {
  afterEach(() => void vi.unstubAllGlobals());
  const other = Wallet.generate();
  const me = "rG31cLyErnqeVj2eomEjBZtq7PYaupGYzL";
  const want = { origin: "https://site.example", chain: "xrpl:1", challenge: "nonce0123456789abcdef" };
  const proof = other.sign(signInTransaction({ address: me, publicKey: other.publicKey }, { origin: want.origin, chain: want.chain, challenge: want.challenge, iat: Math.floor(Date.now() / 1000) }) as never).tx_blob;
  const judge = () => FAMILIES[0]!.verify({ address: me, publicKey: other.publicKey, proof }, want);
  const ledgerSays = (root: object | null) => vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ result: root ? { account_data: { Account: me, ...root }, validated: true } : { error: "actNotFound", validated: true } })));

  it("XRP Ledger: passes only when the ledger lets that key act: a wallet that names somebody else's account does not", async () => {
    ledgerSays({ Flags: 0 });
    expect(await judge()).toEqual({ reason: expect.stringContaining("does not let that key act for it") });
    ledgerSays(null);
    expect(await judge()).toHaveProperty("reason");
    ledgerSays({ Flags: 0, RegularKey: other.classicAddress });
    expect(await judge()).toEqual({ address: me });
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("offline")));
    expect(await judge()).toEqual({ reason: expect.stringContaining("could not be asked") });
  });

  it("Stellar: the same, by the weight of the signer", async () => {
    const stellarFamily = FAMILIES.find((f) => f.family === "stellar")!;
    const [mine, theirs] = [stellarSigner(encodeSeed(new Uint8Array(32).fill(7))), stellarSigner(encodeSeed(new Uint8Array(32).fill(8)))];
    const [account, signer] = [(await mine.getAccount("")).address, (await theirs.getAccount("")).address];
    const core = createWalletCore({ info: { name: "S", chains: ["stellar:testnet"] }, ...stellarHandlers({ signer: { ...theirs, getAccount: async () => ({ address: account, signer }) }, review }) });
    const { result } = await ask(core, "stellar_connect", { chain: "stellar:testnet", challenge: want.challenge });
    const weighs = (weight: number) => vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ account_id: account, signers: [{ key: signer, weight }], thresholds: { med_threshold: 2 } })));
    weighs(1);
    expect(await stellarFamily.verify(result, { ...want, chain: "stellar:testnet" })).toHaveProperty("reason");
    weighs(2);
    expect(await stellarFamily.verify(result, { ...want, chain: "stellar:testnet" })).toEqual({ address: account });
  });
});
