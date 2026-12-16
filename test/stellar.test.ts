// Stellar, judged by Stellar's own SDK: test/fixtures/stellar.json holds transactions it built, hashed and signed
// (make-stellar.mjs), and the SEP-53 and SEP-23 vectors are the standards' own.
import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it, vi } from "vitest";
import { fromBase64, toBase64 } from "../src/base64.js";
import { ByowWallet, newChallenge, verifyAccount } from "../src/index.js";
import { signInText } from "../src/signin.js";
import { createWalletCore, type Review, type SignView } from "../src/wallet/index.js";
import { STELLAR_CHAINS, buildPayment, envelopeOf, stellar, toStroops, type PaymentRequest, type StellarSignResult } from "../src/stellar/profile.js";
import { encodeSeed, seedSigner } from "../src/stellar/signer.js";
import { VERSION, accountKey, decodeKey, encodeKey, isAccount, isDestination } from "../src/stellar/strkey.js";
import { checkSignedPayment, checkSignedTx, hashMessage, keyMayActForAccount, stellarVerified, verifySignIn, verifySignature, type LedgerAccount, type PaymentExpectation } from "../src/stellar/verify.js";
import { describeTx, formatAmount, stellarHandlers, type StellarSigner, type StellarWalletOptions } from "../src/stellar/wallet.js";
import { Unreadable, readTransaction, signaturesFrom, splitEnvelope, transactionHash, withSignatures, writePayment, type PaymentFields } from "../src/stellar/xdr.js";
import fixtures from "./fixtures/stellar.json" with { type: "json" };
import { ask, direct } from "./support/evm.js";
import { random } from "./support/random.js";

const { me, other, issuer } = fixtures.keys;
const SITE = "https://site.example";
const CHAIN = "stellar:testnet";
const NONCE = "nonce0123456789abcdef";
const NOW = 1_797_400_000_000;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const xdrOf = (name: string) => fixtures.cases.find((c) => c.name === name)!;

describe("addresses (SEP-23)", () => {
  it("reads and writes the standard's valid examples", () => {
    const key = "3f0c34bf93ad0d9971d04ccc90f705511c838aad9734a4a2fb0d7a03fc7fe89a";
    const G = "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ";
    expect(hex(accountKey(G)!)).toBe(key);
    expect(encodeKey(VERSION.account, accountKey(G)!)).toBe(G);
    for (const [m, id] of [["MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUQ", "0000000000000000"], ["MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAJLK", "8000000000000000"]]) {
      expect(hex(decodeKey(VERSION.muxed, m)!)).toBe(key + id);
      expect([isDestination(m), isAccount(m)]).toEqual([true, false]);
    }
    expect(hex(decodeKey(VERSION.contract, "CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA")!)).toBe(key);
  });

  it("refuses every one of the standard's invalid examples, a key of another kind, and any single changed letter", () => {
    const invalid = [
      "GAAAAAAAACGC6", "MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUR", "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZA",
      "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUACUSI", "G47QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVP2I", "MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAJLKA",
      "MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAAV75I", "M47QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUQ", "MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUK===",
      "CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA", me.seed, me.address.toLowerCase(), " " + me.address, "", null, 5,
    ];
    for (const v of invalid) expect(isDestination(v), String(v)).toBe(false);
    for (let i = 0; i < 56; i++) expect(isAccount(me.address.slice(0, i) + (me.address[i] === "A" ? "B" : "A") + me.address.slice(i + 1)), `letter ${i}`).toBe(false);
  });

  it("a secret key gives the address the SDK gives", async () => {
    for (const k of Object.values(fixtures.keys)) {
      expect((await seedSigner(k.seed).getAccount(CHAIN)).address).toBe(k.address);
      expect(encodeSeed(decodeKey(VERSION.seed, k.seed)!)).toBe(k.seed);
    }
    expect(() => seedSigner(me.address)).toThrow(TypeError);
  });
});

describe("messages (SEP-53)", () => {
  const seed = "SAKICEVQLYWGSOJS4WW7HZJWAHZVEEBS527LHK5V4MLJALYKICQCJXMW";
  const address = "GBXFXNDLV4LSWA4VB7YIL5GBD7BVNR22SGBTDKMO2SBZZHDXSKZYCP7L";
  const vectors: [string | Uint8Array, string][] = [
    ["Hello, World!", "fO5dbYhXUhBMhe6kId/cuVq/AfEnHRHEvsP8vXh03M1uLpi5e46yO2Q8rEBzu3feXQewcQE5GArp88u6ePK6BA=="],
    ["こんにちは、世界！", "CDU265Xs8y3OWbB/56H9jPgUss5G9A0qFuTqH2zs2YDgTm+++dIfmAEceFqB7bhfN3am59lCtDXrCtwH2k1GBA=="],
    [fromBase64("2zZDP1sa1BVBfLP7TeeMk3sUbaxAkUhBhDiNdrksaFo=")!, "VA1+7hefNwv2NKScH6n+Sljj15kLAge+M2wE7fzFOf+L0MMbssA1mwfJZRyyrhBORQRle10X1Dxpx+UOI4EbDQ=="],
  ];
  it("signs and verifies the standard's own examples", async () => {
    for (const [message, signature] of vectors) {
      expect(toBase64(await seedSigner(seed).sign(hashMessage(message), {} as never))).toBe(signature);
      expect(verifySignature(address, hashMessage(message), signature)).toBe(true);
      expect(verifySignature(me.address, hashMessage(message), signature)).toBe(false);
      expect(verifySignature(address, hashMessage("another"), signature)).toBe(false);
    }
  });
  it("never throws at what it is given, and refuses the keys and signatures that verify for everything", () => {
    for (const s of ["", "AAAA", "not base64", toBase64(new Uint8Array(64)), toBase64(new Uint8Array(65)), null, 5]) expect(verifySignature(address, hashMessage("x"), s as never), String(s)).toBe(false);
    // The all-identity signature: under a careless verifier a small-order key "signs" any message at all.
    for (const point of ["01" + "00".repeat(31), "00".repeat(32), "ec" + "ff".repeat(30) + "7f"]) {
      const weak = encodeKey(VERSION.account, Uint8Array.from(Buffer.from(point, "hex")));
      const sig = Uint8Array.from([...Buffer.from("01" + "00".repeat(31), "hex"), ...new Uint8Array(32)]);
      for (const m of ["a", "b", "c", "d"]) expect(verifySignature(weak, hashMessage(m), sig), point).toBe(false);
    }
  });
});

describe("transactions, against the SDK", () => {
  it("splits, hashes and signs every one of them to the SDK's own bytes, the ones it cannot read included", async () => {
    for (const c of fixtures.cases) {
      const e = splitEnvelope(fromBase64(c.xdr)!);
      const hash = transactionHash(e.signed, STELLAR_CHAINS[c.chain]!.passphrase);
      expect(hex(hash), c.name).toBe(c.hash);
      const signature = await seedSigner(me.seed).sign(hash, {} as never);
      expect(toBase64(withSignatures(e, [{ hint: accountKey(me.address)!.slice(28), signature }])), c.name).toBe(c.signed);
      expect(checkSignedTx(c.xdr, c.signed, { chain: c.chain, signer: me.address }), c.name).toEqual({ ok: true, hash: c.hash });
    }
  });

  it("reads the everyday operations, and says which one it cannot read instead of guessing", () => {
    for (const c of fixtures.cases) {
      const read = () => readTransaction(splitEnvelope(fromBase64(c.xdr)!));
      if (c.unreadable === undefined) expect(read, c.name).not.toThrow();
      else {
        expect(read, c.name).toThrow(Unreadable);
        if (c.unreadable) expect(read, c.name).toThrow(expect.objectContaining({ operation: c.unreadable }));
      }
    }
  });

  it("reads them right", () => {
    const read = (name: string) => readTransaction(splitEnvelope(fromBase64(xdrOf(name).xdr)!));
    const USD = { code: "USD", issuer: issuer.address };
    const LONG = { code: "LongToken12", issuer: issuer.address };
    expect(read("payment")).toEqual({ source: me.address, fee: 100n, sequence: 42n, minTime: 0n, maxTime: 1797500000n, memo: { type: "none" }, operations: [{ type: "payment", destination: other.address, asset: "native", amount: 125000000n }] });
    expect(read("payment of a token")).toMatchObject({ memo: { type: "text", value: new TextEncoder().encode("invoice 42") }, operations: [{ asset: USD, amount: 1n }] });
    expect(read("payment of a token with a long code")).toMatchObject({ memo: { type: "id", value: (1n << 64n) - 1n }, operations: [{ asset: LONG, amount: (1n << 63n) - 1n }] });
    expect(read("payment to a muxed account").operations[0]).toMatchObject({ destination: fixtures.muxed });
    expect(read("payment for another account").operations[0]).toMatchObject({ source: other.address });
    expect(read("createAccount").operations).toEqual([{ type: "createAccount", destination: other.address, startingBalance: 20000000n }]);
    expect(read("path payments").operations).toEqual([
      { type: "pathPaymentStrictSend", sendAsset: "native", sendAmount: 100000000n, destination: other.address, destAsset: USD, destMin: 15000000n, path: [LONG] },
      { type: "pathPaymentStrictReceive", sendAsset: USD, sendMax: 100000000n, destination: other.address, destAsset: "native", destAmount: 30000000n, path: [] },
    ]);
    expect(read("offers").operations).toEqual([
      { type: "manageSellOffer", selling: "native", buying: USD, amount: 50000000n, price: "1/4", offerId: 0n },
      { type: "manageBuyOffer", selling: USD, buying: "native", amount: 70000000n, price: "3/2", offerId: 77n },
      { type: "createPassiveSellOffer", selling: USD, buying: LONG, amount: 10000000n, price: "1/1" },
      { type: "manageSellOffer", selling: "native", buying: USD, amount: 0n, price: "1/1", offerId: 78n },
    ]);
    expect(read("trust lines").operations).toEqual([{ type: "changeTrust", asset: USD, limit: (1n << 63n) - 1n }, { type: "changeTrust", asset: LONG, limit: 10000000000n }, { type: "changeTrust", asset: USD, limit: 0n }]);
    expect(read("no time limit").maxTime).toBe(0n);
    expect(read("a fee bump")).toMatchObject({ source: me.address, feeSource: other.address, fee: 800n, operations: [{ type: "payment" }] });
  });

  it("builds the payment the SDK builds, from what a site knows", () => {
    const base: PaymentRequest = { source: me.address, sequence: "41", destination: other.address, amount: "12.5", fee: 100, now: (1797500000 - 600) * 1000 };
    expect(buildPayment(base)).toBe(xdrOf("payment").xdr);
    expect(buildPayment({ ...base, amount: "0.0000001", asset: { code: "USD", issuer: issuer.address }, memo: "invoice 42" })).toBe(xdrOf("payment of a token").xdr);
    expect(buildPayment({ ...base, amount: "922337203685.4775807", asset: { code: "LongToken12", issuer: issuer.address }, memo: (1n << 64n) - 1n })).toBe(xdrOf("payment of a token with a long code").xdr);
    expect(buildPayment({ ...base, memo: "ご注文 42" })).toBe(xdrOf("memo in another script").xdr);
    const bad: object[] = [{ source: "x" }, { destination: me.seed }, { amount: "0" }, { amount: "-1" }, { amount: "1.00000001" }, { amount: 5 }, { amount: "1e3" }, { amount: "922337203685.4775808" }, { sequence: "x" }, { memo: "x".repeat(29) }, { memo: 1n << 64n }, { fee: 5 }, { asset: { code: "US D", issuer: issuer.address } }, { asset: { code: "USD", issuer: "x" } }];
    for (const over of bad) expect(() => buildPayment({ ...base, ...over } as never), JSON.stringify(over, (_k, v) => (typeof v === "bigint" ? String(v) : v))).toThrow(expect.objectContaining({ code: "bad_params" }));
    expect(toStroops("1")).toBe(10000000n);
  });

  it("reads back what it builds, on random payments", () => {
    const r = random(9);
    for (let i = 0; i < 200; i++) {
      const stroops = (r.big(62) % 10n ** 18n) + 1n;
      const amount = `${stroops / 10000000n}.${(stroops % 10000000n).toString().padStart(7, "0")}`;
      const asset = r.int(2) ? { code: r.pick(["A", "USDC", "ABCDE", "TwelveChars1"]), issuer: issuer.address } : undefined;
      const memo = r.pick([undefined, "hi", BigInt(r.int(1e9))]);
      const destination = r.pick([other.address, fixtures.muxed]);
      const tx = readTransaction(envelopeOf(buildPayment({ source: me.address, sequence: r.big(50), destination, amount, ...(asset ? { asset } : {}), ...(memo === undefined ? {} : { memo }) })));
      expect(tx.operations).toEqual([{ type: "payment", destination, asset: asset ?? "native", amount: stroops }]);
      expect(tx.memo.type).toBe(memo === undefined ? "none" : typeof memo === "string" ? "text" : "id");
    }
  });

  it("refuses bytes that are not a current envelope, and never reads part of one", () => {
    const good = fromBase64(xdrOf("payment").xdr)!;
    for (const b of [new Uint8Array(), new Uint8Array(8), good.slice(1), good.slice(0, -1), Uint8Array.of(...good, 0), Uint8Array.of(0, 0, 0, 0, ...good.slice(4)), Uint8Array.of(0, 0, 0, 9, ...good.slice(4))]) expect(() => splitEnvelope(b)).toThrow(TypeError);
    // Cut or bent anywhere in the middle it is refused or reads as something else: never an exception of another kind.
    for (let i = 4; i < good.length - 4; i++) {
      const bent = good.slice();
      bent[i]! ^= 0xff;
      try {
        expect(readTransaction(splitEnvelope(bent))).not.toEqual(readTransaction(splitEnvelope(good)));
      } catch (e) {
        expect(e instanceof Unreadable || e instanceof TypeError, String(e)).toBe(true);
      }
    }
    expect(signaturesFrom(new Uint8Array(4), 8)).toBeNull();
  });

  it("SECURITY: refuses what it would otherwise read past: padding, conditions, leftovers", () => {
    const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    const read = (b: Uint8Array) => () => readTransaction(splitEnvelope(b));
    const memo = fromBase64(buildPayment({ source: me.address, sequence: "1", destination: other.address, amount: "1", memo: "a" }))!;
    const at = memo.findIndex((x, i) => x === 0x61 && memo[i - 1] === 1 && memo[i - 2] === 0); // "a", then three bytes of padding
    const bent = memo.slice();
    bent[at + 2] = 1;
    expect(read(memo)).not.toThrow();
    expect(read(bent)).toThrow(/padding/);

    const plain = fromBase64(buildPayment({ source: me.address, sequence: "1", destination: other.address, amount: "1" }))!;
    expect(read(Uint8Array.of(...plain.slice(0, -4), 0, 0, 0, 0, ...plain.slice(-4)))).toThrow(/something after/);

    // 52 bytes of envelope type, source, fee and sequence number; then the conditions: a time limit (type 1, 16 bytes) as built.
    const times = [...plain.slice(56, 72)];
    const conditions = (gap: number, signers: number[]) => Uint8Array.of(...plain.slice(0, 52), ...u32(2), ...u32(1), ...times, ...u32(0), ...u32(0), ...new Uint8Array(8), ...u32(gap), ...signers, ...plain.slice(72));
    expect(readTransaction(splitEnvelope(conditions(0, u32(0))))).toEqual(readTransaction(splitEnvelope(plain))); // the same limit, written the newer way
    expect(read(conditions(5, u32(0)))).toThrow(/conditions/);
    expect(read(conditions(0, [...u32(1), ...u32(0), ...new Uint8Array(32)]))).toThrow(/conditions/); // somebody else has to sign as well
  });

  it("refuses an envelope made to be read two ways", () => {
    // A signed envelope whose signature ends in four zero bytes also looks like an unsigned one.
    const e = splitEnvelope(fromBase64(xdrOf("payment").xdr)!);
    const signature = new Uint8Array(64).fill(7, 0, 60);
    expect(() => splitEnvelope(withSignatures(e, [{ hint: new Uint8Array(4), signature }]))).toThrow(/more than one way/);
  });
});

describe("checkSignedTx", () => {
  const c = xdrOf("payment");
  const before = splitEnvelope(fromBase64(c.xdr)!);
  const sign = async (seed: string, hash = transactionHash(before.signed, STELLAR_CHAINS[CHAIN]!.passphrase)) => ({ hint: accountKey((await seedSigner(seed).getAccount(CHAIN)).address)!.slice(28), signature: await seedSigner(seed).sign(hash, {} as never) });
  const check = (xdr: string, o: object = {}) => checkSignedTx(c.xdr, xdr, { chain: CHAIN, signer: me.address, ...o });

  it("refuses another transaction, another network, another signer, and an envelope that came back unsigned", async () => {
    expect(check(c.signed).ok).toBe(true);
    expect(check(xdrOf("payment for another account").signed)).toMatchObject({ ok: false, reason: "the wallet changed the transaction" });
    expect(check(xdrOf("payment on the public network").signed).ok).toBe(false); // the same transaction, signed for the other network
    expect(check(c.signed, { signer: other.address }).ok).toBe(false);
    expect(check(c.xdr)).toMatchObject({ ok: false, reason: "the wallet added no signature" });
    for (const junk of ["", "AAAA", "nope", null]) expect(check(junk as never).ok, String(junk)).toBe(false);
  });

  it("refuses a signature that is not the signer's next to one that is, and one over something else", async () => {
    const mine = await sign(me.seed);
    const theirs = await sign(other.seed);
    expect(check(toBase64(withSignatures(before, [mine, theirs]))).ok).toBe(false);
    expect(check(toBase64(withSignatures(before, [{ ...mine, hint: theirs.hint }]))).ok).toBe(false);
    expect(check(toBase64(withSignatures(before, [await sign(me.seed, new Uint8Array(32))]))).ok).toBe(false);
  });

  it("keeps other people's signatures where they were", async () => {
    const shared = xdrOf("already signed by somebody else");
    expect(checkSignedTx(shared.xdr, shared.signed, { chain: CHAIN, signer: me.address }).ok).toBe(true);
    const without = toBase64(withSignatures({ ...splitEnvelope(fromBase64(shared.xdr)!), signatures: [] }, [await sign(me.seed)]));
    expect(checkSignedTx(shared.xdr, without, { chain: CHAIN, signer: me.address })).toMatchObject({ ok: false, reason: expect.stringMatching(/dropped a signature/) });
  });
});

// ---------------------------------------------------------------------------------------------

function wallet(o: Partial<StellarWalletOptions> & { approve?: boolean } = {}) {
  const shown: SignView[] = [];
  const review: Review = { connect: async () => o.approve ?? true, sign: async (v) => (shown.push(v), o.approve ?? true) };
  const core = createWalletCore({ info: { name: "Stellar Wallet", chains: [CHAIN, "stellar:pubnet"] }, ...stellarHandlers({ signer: seedSigner(me.seed, [CHAIN, "stellar:pubnet"]), review, ...o }) });
  return { core, shown };
}
const site = (core: Parameters<typeof direct>[0], opts: object = {}) => new ByowWallet(direct(core, SITE), { profiles: [stellarVerified({ origin: SITE, ...opts })] });
const code = (r: any) => r.error?.code;
const E = { bad_params: -32602, internal: -32603, user_rejected: 4001, wrong_account: 4101, unsupported_chain: 4300, unsupported_tx: 4301, expired: 4302 };
const multisig: StellarSigner = { ...seedSigner(other.seed), getAccount: async () => ({ address: me.address, signer: other.address }) };
const ledger = (over: object = {}): LedgerAccount => ({ account_id: me.address, signers: [{ key: me.address, weight: 1 }], thresholds: { med_threshold: 0 }, ...over });

describe("a site and a Stellar wallet that have never heard of each other", () => {
  it("signs in with one approval, and the server proves the address", async () => {
    const challenge = newChallenge();
    const account = JSON.parse(JSON.stringify(await site(wallet().core).connect({ chains: ["stellar:pubnet", CHAIN], challenge })));
    expect(account).toMatchObject({ chain: "stellar:pubnet", address: me.address });
    const o = { profiles: [stellarVerified({ origin: SITE })], chains: ["stellar:pubnet"], challenge };
    expect(await verifyAccount(account, o)).toMatchObject({ ok: true, address: me.address });
    expect((await verifyAccount({ ...account, address: other.address }, o)).ok).toBe(false);
    expect((await verifyAccount(account, { ...o, challenge: newChallenge() })).ok).toBe(false);
    expect((await verifyAccount({ ...account, chain: CHAIN }, { ...o, chains: [CHAIN] })).ok).toBe(false);
  });

  it("pays: signed, checked in the page, then matched to the invoice on the server", async () => {
    const xdr = buildPayment({ source: me.address, sequence: "41", destination: other.address, amount: "12.5", memo: "invoice 42" });
    const submit = vi.fn(async () => ({ accepted: true }));
    const { core, shown } = wallet({ network: { submit } });
    const r = await site(core).request<StellarSignResult>("stellar_signTransaction", { chain: CHAIN, xdr, account: me.address });
    expect(r).toMatchObject({ address: me.address, submitted: true, hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(submit).toHaveBeenCalledWith(CHAIN, r.xdr);
    expect(checkSignedPayment(r.xdr, { chain: CHAIN, account: me.address, destination: other.address, amount: "12.50", memo: "invoice 42" })).toMatchObject({ ok: true, hash: r.hash });
    expect(shown[0]).toMatchObject({ what: "transaction", fee: "up to 0.01 XLM", submit: true });
    expect(shown[0]!.rows.map((x) => [x.label, x.value]).slice(0, 4)).toEqual([["Action", "Send a payment"], ["To", other.address], ["Amount", "12.5 XLM"], ["Memo", "invoice 42"]]);
  });

  it("signs a message, as text or as bytes, with the same signature for the same bytes", async () => {
    const a = await site(wallet().core).request("stellar_signMessage", { chain: CHAIN, message: "gm" });
    const b = await site(wallet().core).request("stellar_signMessage", { chain: CHAIN, data: new TextEncoder().encode("gm") });
    expect(a).toEqual(b);
  });

  it("signs a transaction whose contract call it cannot read only when the wallet's author can explain it", async () => {
    const { xdr } = xdrOf("a contract call");
    expect((await ask(wallet().core, "stellar_signTransaction", { chain: CHAIN, xdr })).error).toMatchObject({ code: E.unsupported_tx, message: expect.stringContaining("invokeHostFunction") });
    const explained = wallet({ describe: (_x, _c, tx) => (tx === null ? [{ label: "Action", value: "Swap 5" }] : undefined), transactions: "*" });
    await expect(site(explained.core).request("stellar_signTransaction", { chain: CHAIN, xdr })).resolves.toMatchObject({ hash: xdrOf("a contract call").hash });
    expect(explained.shown[0]!.rows).toEqual([{ label: "Action", value: "Swap 5" }, { label: "Network", value: "Stellar Testnet" }]);
    expect(explained.shown[0]!.fee).toMatch(/^up to 0\.\d+ XLM$/); // the most it can cost is readable even when the rest is not
    const dear = fromBase64(xdr)!;
    dear.fill(0xff, 40, 44); // the fee comes after the type and the source account
    expect((await ask(wallet({ describe: () => [{ label: "Action", value: "Swap 5" }] }).core, "stellar_signTransaction", { chain: CHAIN, xdr: toBase64(dear) })).error.code).toBe(E.unsupported_tx);
  });
});

describe("SECURITY: a Stellar wallet signs nobody into anywhere but the site that asks", () => {
  it("a SEP-10 login is a transaction: one for another domain is refused unseen, one for the asking site is called what it is", async () => {
    const w = wallet();
    for (const xdr of Object.values(fixtures.logins)) {
      const own = xdr === fixtures.logins["site.example"];
      const r = await ask(w.core, "stellar_signTransaction", { chain: CHAIN, xdr });
      if (own) expect(r.result).toMatchObject({ submitted: false });
      else expect(r.error).toMatchObject({ code: E.unsupported_tx, message: expect.stringContaining("anchor.example") });
    }
    expect(w.shown).toHaveLength(1);
    expect(w.shown[0]!.rows).toEqual([{ label: "Action", value: "Sign in to site.example" }, { label: "Network", value: "Stellar Testnet" }]);
    const unknown = await ask(w.core, "stellar_signTransaction", { chain: CHAIN, xdr: fixtures.logins["site.example"] }, { origin: null, originProof: "none", carrier: "link" });
    expect(code(unknown)).toBe(E.unsupported_tx);
  });

  it("not even through a custom describe; a wallet that wants to allow an anchor says so by name", async () => {
    const xdr = fixtures.logins["anchor.example"];
    expect(code(await ask(wallet({ describe: () => [{ label: "x", value: "y" }] }).core, "stellar_signTransaction", { chain: CHAIN, xdr }))).toBe(E.unsupported_tx);
    const w = wallet({ allowLogin: (domain, origin) => domain === "anchor.example" && origin === SITE });
    expect((await ask(w.core, "stellar_signTransaction", { chain: CHAIN, xdr })).result).toBeDefined();
    expect(w.shown[0]!.rows[0]!.value).toBe("Sign in to anchor.example"); // and the user reads which
  });

  it("never submits a login, and refuses anything else that could never apply", async () => {
    const submit = vi.fn(async () => ({ accepted: true }));
    await ask(wallet({ network: { submit } }).core, "stellar_signTransaction", { chain: CHAIN, xdr: fixtures.logins["site.example"] });
    expect(submit).not.toHaveBeenCalled();
    const zero = buildPayment({ source: me.address, sequence: "0", destination: other.address, amount: "1" }); // sequence 1: fine
    expect((await ask(wallet().core, "stellar_signTransaction", { chain: CHAIN, xdr: zero })).result).toBeDefined();
    const never = fromBase64(zero)!;
    never[51] = 0; // type, account and fee are 44 bytes; the sequence number is the next 8
    expect(readTransaction(splitEnvelope(never)).sequence).toBe(0n);
    expect(code(await ask(wallet().core, "stellar_signTransaction", { chain: CHAIN, xdr: toBase64(never) }))).toBe(E.bad_params);
  });

  it("a message that is a sign-in to another site is refused, and one to the asking site is not", async () => {
    const text = (origin: string) => signInText({ origin, blockchain: "Stellar", address: me.address, reference: "testnet", challenge: NONCE, issuedAt: new Date().toISOString() });
    const w = wallet();
    expect(code(await ask(w.core, "stellar_signMessage", { chain: CHAIN, message: text("https://bank.example") }))).toBe(E.bad_params);
    expect(code(await ask(w.core, "stellar_signMessage", { chain: CHAIN, data: toBase64(new TextEncoder().encode(text("https://bank.example"))) }))).toBe(E.bad_params);
    expect(w.shown).toEqual([]);
    expect((await ask(w.core, "stellar_signMessage", { chain: CHAIN, message: text(SITE) })).result).toBeDefined();
  });
});

describe("another key that may sign for an account", () => {
  const challenge = NONCE;
  it("is refused unless the ledger can be asked, and then the ledger decides, for the account's own key too", async () => {
    const core = wallet({ signer: multisig }).core;
    await expect(site(core).connect({ chains: [CHAIN], challenge })).rejects.toMatchObject({ code: "invalid_response" });
    const asking = (account: unknown, c = core) => site(c, { account: async () => account }).connect({ chains: [CHAIN], challenge });
    await expect(asking(ledger({ signers: [{ key: me.address, weight: 1 }, { key: other.address, weight: 1 }] }))).resolves.toMatchObject({ address: me.address });
    await expect(asking(ledger())).rejects.toMatchObject({ code: "invalid_response" });
    await expect(asking(null)).rejects.toMatchObject({ code: "invalid_response" });
    await expect(asking(ledger({ signers: [{ key: me.address, weight: 0 }, { key: other.address, weight: 1 }] }), wallet().core)).rejects.toMatchObject({ code: "invalid_response" }); // its own key was retired
    await expect(asking(null, wallet().core)).resolves.toMatchObject({ address: me.address }); // brand new, not on the ledger yet
  });

  it("SECURITY: cannot pass a message off as the account's either", async () => {
    await expect(site(wallet({ signer: multisig }).core).request("stellar_signMessage", { chain: CHAIN, message: "gm" })).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("can sign a transaction, with its name on it: whether it may is asked when the transaction is submitted", async () => {
    const r = await site(wallet({ signer: multisig }).core).request("stellar_signTransaction", { chain: CHAIN, xdr: xdrOf("payment").xdr, account: me.address });
    expect(r).toMatchObject({ address: me.address, signer: other.address });
  });

  it("answers as itself when the site asked for that key, as it does when several people sign one transaction", async () => {
    const r = await site(wallet({ signer: multisig }).core).request("stellar_signTransaction", { chain: CHAIN, xdr: xdrOf("payment").xdr, account: other.address });
    expect(r.address).toBe(other.address);
    expect(r.signer).toBeUndefined();
    // A message too: it is that key's own, so there is no ledger to ask.
    await expect(site(wallet({ signer: multisig }).core).request("stellar_signMessage", { chain: CHAIN, message: "gm", account: other.address })).resolves.toMatchObject({ address: other.address });
  });

  it("keyMayActForAccount: enough weight by itself, for the right account", () => {
    const two = (weight: number, med: number) => ledger({ signers: [{ key: me.address, weight: 1 }, { key: other.address, weight }], thresholds: { med_threshold: med } });
    expect(keyMayActForAccount(me.address, other.address, two(2, 2))).toBe(true);
    expect(keyMayActForAccount(me.address, other.address, two(1, 2))).toBe(false);
    expect(keyMayActForAccount(me.address, other.address, two(0, 0))).toBe(false);
    expect(keyMayActForAccount(me.address, issuer.address, two(5, 0))).toBe(false);
    expect(keyMayActForAccount(other.address, other.address, two(5, 0))).toBe(false); // somebody else's ledger entry
  });
});

describe("verifySignIn", () => {
  const text = (over: object = {}) => signInText({ origin: SITE, blockchain: "Stellar", address: me.address, reference: "testnet", challenge: NONCE, issuedAt: new Date(NOW).toISOString(), ...over });
  const proof = async (message = text(), seed = me.seed) => ({ message, signature: toBase64(await seedSigner(seed).sign(hashMessage(message), {} as never)) });
  const want = (over: object = {}) => ({ origin: SITE, chain: CHAIN, challenge: NONCE, now: NOW + 5000, ...over });

  it("proves the address for this site, chain and nonce, and nothing else", async () => {
    expect(verifySignIn(await proof(), want())).toEqual({ ok: true, address: me.address, signer: me.address, iat: NOW / 1000 });
    for (const over of [{ origin: "https://evil.example" }, { chain: "stellar:pubnet" }, { challenge: "othernonce123" }, { challenge: undefined }, { now: NOW + 3_600_000 }]) expect(verifySignIn(await proof(), want(over)).ok, JSON.stringify(over)).toBe(false);
  });

  it("SECURITY: a stranger's signature is not you, whether or not it says whose it is", async () => {
    const p = await proof(text(), other.seed);
    expect(verifySignIn(p, want())).toMatchObject({ ok: false, reason: "signature does not verify" });
    expect(verifySignIn({ ...p, signer: other.address }, want())).toMatchObject({ ok: false, reason: expect.stringContaining("not this account's own") });
    expect(verifySignIn({ ...p, signer: other.address }, want({ allowOtherKeys: true }))).toMatchObject({ ok: true, address: me.address, signer: other.address });
  });

  it("never throws at what a visitor sends", async () => {
    const good = await proof();
    for (const junk of [null, 5, "x", {}, { message: "a\n" + me.address, signature: good.signature }, { ...good, signature: "x" }, { ...good, signer: 5 }, { ...good, message: good.message + " " }]) expect(verifySignIn(junk, want()).ok).toBe(false);
  });
});

describe("checkSignedPayment", () => {
  const want = (over: Partial<PaymentExpectation> = {}): PaymentExpectation => ({ chain: CHAIN, account: me.address, destination: other.address, amount: "12.5", now: NOW, ...over });
  it("accepts exactly the invoice", () => {
    expect(checkSignedPayment(xdrOf("payment").signed, want())).toEqual({ ok: true, hash: xdrOf("payment").hash, maxTime: 1797500000 });
    expect(checkSignedPayment(xdrOf("payment of a token").signed, want({ amount: "0.0000001", asset: { code: "USD", issuer: issuer.address }, memo: "invoice 42" })).ok).toBe(true);
    expect(checkSignedPayment(xdrOf("payment of a token with a long code").signed, want({ amount: "922337203685.4775807", asset: { code: "LongToken12", issuer: issuer.address }, memo: 18446744073709551615n })).ok).toBe(true);
  });

  it("SECURITY: refuses the invoice with something else behind it", async () => {
    // One payment as built, and the same one twice: the operations are counted at byte 76 and begin at byte 80.
    const one = fromBase64(buildPayment({ source: me.address, sequence: "1", destination: other.address, amount: "12.5", now: NOW }))!;
    const op = one.slice(80, -8);
    const two = Uint8Array.of(...one.slice(0, 76), 0, 0, 0, 2, ...op, ...op, ...one.slice(-8));
    for (const [xdr, ok] of [[one, true], [two, false]] as const) {
      const signed = (await ask(wallet().core, "stellar_signTransaction", { chain: CHAIN, xdr: toBase64(xdr) })).result.xdr;
      expect(checkSignedPayment(signed, want())).toMatchObject(ok ? { ok } : { ok, reason: "not a single payment" });
    }
  });

  it("refuses everything that is not", () => {
    const cases: [string, Partial<PaymentExpectation>, RegExp][] = [
      ["payment", { amount: "12.4" }, /amount/],
      ["payment", { destination: issuer.address }, /destination/],
      ["payment", { account: other.address }, /not from the account/],
      ["payment", { memo: "invoice 42" }, /memo/],
      ["payment", { asset: { code: "USD", issuer: issuer.address } }, /asset/],
      ["payment", { chain: "stellar:pubnet" }, /not signed/],
      ["payment", { now: 1797500000_000 }, /passed/],
      ["payment of a token", { amount: "0.0000001", asset: { code: "USD", issuer: other.address }, memo: "invoice 42" }, /asset/],
      ["payment of a token", { amount: "0.0000001", asset: { code: "USD", issuer: issuer.address } }, /memo/],
      ["payment to a muxed account", { destination: fixtures.muxed }, /memo/],
      ["payment for another account", {}, /not from the account/],
      ["path payments", {}, /not a single payment/],
      ["no time limit", {}, /no time limit/],
      ["a fee bump", {}, /not from the account/],
      ["a contract call", {}, /invokeHostFunction/],
      ["already signed by somebody else", {}, /not signed/],
    ];
    for (const [name, over, reason] of cases) expect(checkSignedPayment(xdrOf(name).signed, want(over)), `${name} ${Object.keys(over)}`).toMatchObject({ ok: false, reason: expect.stringMatching(reason) });
    expect(checkSignedPayment(xdrOf("payment").xdr, want())).toMatchObject({ ok: false, reason: expect.stringMatching(/not signed/) });
    for (const junk of ["", "x", null]) expect(checkSignedPayment(junk as never, want()).ok).toBe(false);
  });
});

describe("what the kit refuses, and what it never says", () => {
  it("refuses malformed and foreign requests before any UI", async () => {
    const w = wallet();
    const { xdr } = xdrOf("payment");
    const cases: [string, object, number][] = [
      ["stellar_connect", { chain: "stellar:futurenet" }, E.unsupported_chain],
      ["stellar_connect", { chain: CHAIN, challenge: "has-a-dash" }, E.bad_params],
      ["stellar_signTransaction", { chain: CHAIN }, E.bad_params],
      ["stellar_signTransaction", { chain: CHAIN, xdr: "AAAA" }, E.bad_params],
      ["stellar_signTransaction", { chain: CHAIN, xdr: xdr.slice(0, -4) }, E.bad_params],
      ["stellar_signTransaction", { chain: CHAIN, xdr, account: "x" }, E.bad_params],
      ["stellar_signTransaction", { chain: CHAIN, xdr, submit: "yes" }, E.bad_params],
      ["stellar_signMessage", { chain: CHAIN, message: "a", data: "YQ==" }, E.bad_params],
      ["stellar_signMessage", { chain: CHAIN, data: "YQ" }, E.bad_params],
      ["stellar_signTransaction", { chain: CHAIN, xdr: xdrOf("setOptions hands over an account").xdr }, E.unsupported_tx],
      ["stellar_signTransaction", { chain: CHAIN, xdr: xdrOf("accountMerge gives everything away").xdr }, E.unsupported_tx],
      ["stellar_signTransaction", { chain: CHAIN, xdr: buildPayment({ source: me.address, sequence: "1", destination: other.address, amount: "1", fee: 10_000_001 }) }, E.unsupported_tx],
    ];
    for (const [method, params, want] of cases) expect(code(await ask(w.core, method, params)), JSON.stringify(params).slice(0, 80)).toBe(want);
    expect(w.shown).toEqual([]);
  });

  it("names no account before approval, and refuses a mismatch only afterwards", async () => {
    for (const [method, params] of [["stellar_signTransaction", { xdr: xdrOf("payment").xdr }], ["stellar_signMessage", { message: "hi" }]] as const) {
      const w = wallet();
      const r = await ask(w.core, method, { chain: CHAIN, account: issuer.address, ...params });
      expect(w.shown, method).toHaveLength(1);
      expect(code(r), method).toBe(E.wrong_account);
      expect(JSON.stringify(r)).not.toContain(me.address);
      expect(code(await ask(wallet({ approve: false }).core, method, { chain: CHAIN, ...params }))).toBe(E.user_rejected);
    }
  });

  it("catches a signer that signs something else, and leaks none of its errors", async () => {
    for (const sign of [seedSigner(other.seed).sign, async () => new Uint8Array(64), async () => "nope" as never, async () => { throw new Error("seed SECRET"); }]) {
      for (const [method, params] of [["stellar_signTransaction", { xdr: xdrOf("payment").xdr }], ["stellar_signMessage", { message: "hi" }], ["stellar_connect", { challenge: NONCE }]] as const) {
        const r = await ask(wallet({ signer: { ...seedSigner(me.seed), sign } }).core, method, { chain: CHAIN, ...params });
        expect(code(r), method).toBe(E.internal);
        expect(JSON.stringify(r)).not.toContain("SECRET");
      }
    }
  });

  it("hands the transaction back whatever the network says, and does not sign for a link that expired", async () => {
    const failing = wallet({ network: { submit: async () => { throw new Error("down"); } } });
    expect((await ask(failing.core, "stellar_signTransaction", { chain: CHAIN, xdr: xdrOf("payment").xdr })).result).toMatchObject({ submitted: false, xdr: xdrOf("payment").signed });
    const submit = vi.fn(async () => ({ accepted: true }));
    expect((await ask(wallet({ network: { submit } }).core, "stellar_signTransaction", { chain: CHAIN, xdr: xdrOf("payment").xdr, submit: false })).result).toMatchObject({ submitted: false });
    expect(submit).not.toHaveBeenCalled();
    let now = NOW;
    const late = async () => ((now += 3_600_000), true);
    const slow = wallet({ now: () => now, review: { connect: late, sign: late } });
    for (const [method, params] of [["stellar_signTransaction", { xdr: xdrOf("payment").xdr }], ["stellar_signMessage", { message: "hi" }], ["stellar_connect", { challenge: NONCE }]] as const) {
      expect(code(await ask(slow.core, method, { chain: CHAIN, ...params }, { carrier: "link", expires: now / 1000 + 60 })), method).toBe(E.expired);
    }
  });

  it("the site finds out from the manifest which operations a wallet signs, before any window asks", async () => {
    const sent: any[] = [];
    const w = new ByowWallet(direct(wallet().core, SITE, sent), { profiles: [stellarVerified({ origin: SITE })] });
    const { core } = wallet({ transactions: ["payment"] });
    const strict = new ByowWallet(direct(core, SITE, sent), { profiles: [stellarVerified({ origin: SITE })] });
    await expect(strict.request("stellar_signTransaction", { chain: CHAIN, xdr: xdrOf("trust lines").xdr })).rejects.toMatchObject({ code: "unsupported_tx" });
    expect(sent).toEqual([]);
    await expect(w.request("stellar_signTransaction", { chain: CHAIN, xdr: xdrOf("trust lines").xdr })).resolves.toBeDefined();
  });
});

describe("what the user reads", () => {
  const rows = (name: string) => describeTx(readTransaction(envelopeOf(xdrOf(name).xdr)), CHAIN, me.address);
  const lines = (name: string) => rows(name).map((r) => `${r.label}: ${r.value}${r.warn ? " (!)" : ""}`);

  it("every operation in words, with the issuer of every token", () => {
    expect(lines("path payments")).toEqual([
      "Step: 1 of 2", "Action: Send a payment that is exchanged on the way", `To: ${other.address}`, "You send: 10 XLM", "They receive at least: 1.5 USD", `Issuer: ${issuer.address}`,
      "Step: 2 of 2", "Action: Send a payment that is exchanged on the way", `To: ${other.address}`, "You send at most: 10 USD", `Issuer: ${issuer.address}`, "They receive: 3 XLM",
      "Valid until: 2026-12-17 09:33:20 UTC", "Network: Stellar Testnet",
    ]);
    expect(lines("offers").filter((l) => /Action|Sell|Buy|Price/.test(l))).toEqual(["Action: Place an offer on the exchange", "Sell: 5 XLM", "Price for one: 1/4 = 0.25", "Action: Change offer 77", "Buy: 7 XLM", "Price for one: 3/2 = 1.5", "Action: Place an offer on the exchange", "Sell: 1 USD", "Price for one: 1/1 = 1", "Action: Cancel offer 78"]);
    expect(lines("trust lines").filter((l) => /Action|Limit/.test(l))).toEqual(["Action: Allow a token in your account", "Limit: None", "Action: Allow a token in your account", "Limit: 1,000", "Action: Stop holding a token"]);
    expect(lines("data").filter((l) => /Action|Name|Value/.test(l))).toEqual(["Action: Store data in your account", "Name: config", "Value: hello", "Action: Store data in your account", "Name: blob", "Value: 0x00ff10 (!)", "Action: Delete data from your account", "Name: gone"]);
    expect(lines("createAccount").slice(0, 3)).toEqual(["Action: Open a new account with a payment", `To: ${other.address}`, "Amount: 2 XLM"]);
  });

  it("what could surprise: another account's money, no time limit, a memo that is not text, somebody else paying the fee", () => {
    expect(lines("payment for another account")).toContain(`From: ${other.address} (!)`);
    expect(lines("no time limit")).toContain("Valid until: Never expires (!)");
    expect(lines("memo that is not text")).toContain("Memo: 0xff0041 (!)");
    expect(lines("not yet valid")).toContain("Not before: 2026-12-16 05:46:40 UTC");
    expect(lines("a fee bump")).toContain(`Fee paid by: ${other.address}`);
  });

  it("a token that calls itself XLM is called out", () => {
    const tx = readTransaction(envelopeOf(buildPayment({ source: me.address, sequence: "1", destination: other.address, amount: "1", asset: { code: "XLM", issuer: issuer.address } })));
    expect(describeTx(tx, CHAIN, me.address).find((r) => r.label === "Amount")).toMatchObject({ value: "1 XLM", warn: "A token called XLM is not XLM" });
  });

  it("formats amounts exactly", () => {
    expect([0n, 1n, 10000000n, 12345678901234n].map(formatAmount)).toEqual(["0", "0.0000001", "1", "1,234,567.8901234"]);
  });
});

it("the profile only knows the two networks Stellar has", () => {
  for (const chain of ["stellar:mainnet", "stellar:", "stellar:constructor", "xrpl:0", 5]) expect(() => stellar.validateParams("stellar_connect", { chain }), String(chain)).toThrow(expect.objectContaining({ code: "bad_params" }));
});

it("base64 has one spelling", () => {
  expect(fromBase64("YQ==")).toEqual(Uint8Array.of(97));
  for (const bad of ["YQ", "YQ=", "YR==", "YQ==\n", " YQ==", "Y-==", "=", "====", null, 5]) expect(fromBase64(bad), String(bad)).toBeNull();
  expect(fromBase64("AAAA", 2)).toBeNull();
});

// ---------------------------------------------------------------------------------------------
// What an independent review found in this family in December 2026. Each was shown to work before it was fixed.

describe("review findings, December 2026", () => {
  const muxed = (address: string, id = 7) => encodeKey(VERSION.muxed, Uint8Array.of(...accountKey(address)!, 0, 0, 0, 0, 0, 0, 0, id));
  const pay = (over: Partial<PaymentFields> = {}) => toBase64(writePayment({ source: me.address, sequence: 42n, fee: 100, maxTime: BigInt(Math.floor(NOW / 1000) + 600), memo: { type: "none" }, destination: other.address, asset: "native", amount: 125_000_000n, ...over }));

  it("the user's own account is theirs in its muxed form too: the number in it means nothing to the network", async () => {
    const w = wallet();
    const r = await ask(w.core, "stellar_signTransaction", { chain: CHAIN, xdr: pay({ source: muxed(me.address) }) });
    const from = w.shown[0]!.rows.find((x) => x.label === "From")!;
    expect(from).toEqual({ label: "From", value: muxed(me.address) }); // no "this is not the account you are signing with"
    expect(checkSignedPayment(r.result.xdr, { chain: CHAIN, account: me.address, destination: other.address, amount: "12.5", now: NOW })).toMatchObject({ ok: true });
    const theirs = wallet();
    await ask(theirs.core, "stellar_signTransaction", { chain: CHAIN, xdr: pay({ source: muxed(other.address) }) });
    expect(theirs.shown[0]!.rows.find((x) => x.label === "From")).toMatchObject({ value: muxed(other.address), warn: expect.any(String) });
  });

  it("verifies as strictly as the network: a signature that passes only the looser equation is refused", async () => {
    // The key's owner can add a point of small order to R. Half of the world's verifiers accept that, and the network does not.
    const Point = ed25519.Point;
    const number = (b: Uint8Array) => b.reduceRight((n, x) => (n << 8n) | BigInt(x), 0n);
    const hash = transactionHash(splitEnvelope(fromBase64(pay())!).signed, STELLAR_CHAINS[CHAIN]!.passphrase);
    const { scalar, pointBytes } = ed25519.utils.getExtendedPublicKey(decodeKey(VERSION.seed, me.seed)!);
    const make = (torsion: boolean) => {
      const r = 123456789n;
      const R = (torsion ? Point.BASE.multiply(r).add(Point.fromHex("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05")) : Point.BASE.multiply(r)).toBytes();
      const k = number(createHash("sha512").update(R).update(pointBytes).update(hash).digest()) % Point.Fn.ORDER;
      return Uint8Array.of(...R, ...Point.Fn.toBytes((r + k * scalar) % Point.Fn.ORDER));
    };
    expect(ed25519.verify(make(true), hash, pointBytes, { zip215: false })).toBe(true); // the looser one
    expect(verifySignature(me.address, hash, make(true))).toBe(false);
    expect(verifySignature(me.address, hash, make(false))).toBe(true);
  });

  it("a token is the bytes of its code: one that a text decoder would tidy up is not read as another", async () => {
    const xdr = fromBase64(pay({ asset: { code: "A", issuer: issuer.address } }))!;
    const at = Buffer.from(xdr).indexOf(Buffer.from([0, 0, 0, 1, 0x41, 0, 0, 0])) + 4;
    expect(readTransaction(splitEnvelope(xdr)).operations[0]).toMatchObject({ asset: { code: "A" } });
    xdr.set([0xef, 0xbb, 0xbf, 0x41], at); // a byte order mark, and then "A"
    expect(() => readTransaction(splitEnvelope(xdr))).toThrow(/asset code/);
  });

  it("SECURITY: a plain http page does not get a login to the https site of the same name", async () => {
    const xdr = fixtures.logins["site.example"];
    const login = async (origin: string) => (await ask(wallet().core, "stellar_signTransaction", { chain: CHAIN, xdr }, { origin })).error?.code;
    expect(await login("https://site.example")).toBeUndefined();
    expect(await login("http://site.example")).toBe(E.unsupported_tx);
    expect(await login("https://site.example:8443")).toBe(E.unsupported_tx);
  });
});
