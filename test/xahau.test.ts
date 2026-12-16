// Xahau: an XRP Ledger fork with its own coin (XAH), its own transaction types, and numbers the XRP Ledger gave to
// other things. These tests build real Xahau transactions with Xahau's own codec (the `xahau-binary-codec` package,
// and `ripple-binary-codec` given Xahau's server_definitions) and check what the verifier does with and without it.
import { createHash } from "node:crypto";
import { decode as rbcDecode, encode as rbcEncode, encodeForSigning as rbcEncodeForSigning, XrplDefinitions } from "ripple-binary-codec";
import { sign } from "ripple-keypairs";
import * as xahauCodec from "xahau-binary-codec";
import { Wallet, decode, hashes } from "xrpl";
import { describe, expect, it, vi } from "vitest";
import { ByowError } from "../src/protocol.js";
import { XAHAU_CHAINS, XRPL_CHAINS, currencyLabel, describeTx, formatDrops, nativeCoin, signInTransaction } from "../src/xrpl/profile.js";
import { DEFAULT_SERVERS, networkIdFor, seedSigner } from "../src/xrpl/signer.js";
import { xrplHandlers, type XrplNetwork } from "../src/xrpl/wallet.js";
import { signedTxId } from "../src/xrpl/sha512.js";
import { defaultCodec, checkSignedPayment, checkSignedTx, verifySignIn, xrplVerified, type Codec } from "../src/xrpl/verify.js";
import definitions from "./fixtures/xahau-server-definitions.json" with { type: "json" };

const W = Wallet.fromSeed("sEdTM1uX8pu2do5XvTnutH6HsouMaM2"); // a published example seed: holds nothing
const MAINNET = "xrpl:21337";
const TESTNET = "xrpl:21338";
const GENESIS = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh"; // Xahau's genesis account, ClaimReward's Issuer
const DEST = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";
const ORIGIN = "https://site.example";
const NONCE = "nonce-123456";
const NOW = 1731326400_000;

/** Sign `tx` with W through `codec`, as a Xahau wallet would, and return the blob. */
function signWith(codec: Codec, tx: Record<string, unknown>): string {
  const t: Record<string, unknown> = { ...tx, SigningPubKey: W.publicKey };
  t.TxnSignature = sign(codec.encodeForSigning(t), W.privateKey);
  return codec.encode(t);
}
const fills = { Account: W.classicAddress, Fee: "12", Sequence: 5, LastLedgerSequence: 1000, NetworkID: 21337 };

// The codec a site builds from the package Xahau publishes, and the other way: xrpl's codec given Xahau's definitions.
const fromPackage: Codec = xahauCodec;
const defs = new XrplDefinitions(definitions as never);
const fromDefinitions: Codec = {
  decode: (blob) => rbcDecode(blob, defs),
  encode: (tx) => rbcEncode(tx as never, defs),
  encodeForSigning: (tx) => rbcEncodeForSigning(tx as never, defs),
};

describe("Xahau's chains and its coin", () => {
  it("lists Xahau's two networks beside the XRP Ledger's, and nowhere else", () => {
    expect(XRPL_CHAINS).toMatchObject({ [MAINNET]: "Xahau Mainnet", [TESTNET]: "Xahau Testnet", "xrpl:0": "XRPL Mainnet" });
    expect(XAHAU_CHAINS).toEqual([MAINNET, TESTNET]);
  });

  it("names the native coin per chain", () => {
    expect(nativeCoin(MAINNET)).toBe("XAH");
    expect(nativeCoin(TESTNET)).toBe("XAH");
    for (const c of ["xrpl:0", "xrpl:1", "xrpl:2", undefined]) expect(nativeCoin(c)).toBe("XRP");
  });

  it("formats drops as the chain's coin, and as XRP when no chain is given", () => {
    expect(formatDrops("1500000", MAINNET)).toBe("1.5 XAH");
    expect(formatDrops("12", TESTNET)).toBe("0.000012 XAH");
    expect(formatDrops("1500000", "xrpl:0")).toBe("1.5 XRP");
    expect(formatDrops("1500000")).toBe("1.5 XRP");
  });

  it("the review shows XAH on Xahau and flags a token that calls itself XAH, not XRP", () => {
    const pay = { TransactionType: "Payment", Destination: DEST, Amount: "2000000" };
    expect(describeTx(pay, MAINNET).find((r) => r.label === "Amount")?.value).toBe("2 XAH");
    expect(describeTx(pay).find((r) => r.label === "Amount")?.value).toBe("2 XRP");
    expect(currencyLabel("XAH", MAINNET).warn).toBe("A token called XAH is not XAH");
    expect(currencyLabel("xah", MAINNET).warn).toBeDefined();
    expect(currencyLabel("XRP", "xrpl:0").warn).toBe("A token called XRP is not XRP");
    expect(currencyLabel("XAH", "xrpl:0").warn).toBeUndefined(); // on the XRP Ledger, XAH is only a name
    const hexXah = "58414800" + "0".repeat(32);
    expect(currencyLabel(hexXah, MAINNET).warn).toBe("A token called XAH is not XAH");
  });

  it("a network above id 1024 must be told which it is, and one at or below must not", () => {
    expect([MAINNET, TESTNET].map(networkIdFor)).toEqual([21337, 21338]);
    for (const c of ["xrpl:0", "xrpl:1", "xrpl:2", "xrpl:1024"]) expect(networkIdFor(c), c).toBeUndefined();
    expect(networkIdFor("xrpl:1025")).toBe(1025);
  });

  it("the reference network list has Xahau's public servers", () => {
    expect(DEFAULT_SERVERS[MAINNET]).toBe("wss://xahau.network");
    expect(DEFAULT_SERVERS[TESTNET]).toBe("wss://xahau-test.net");
  });
});

describe("a codec built with Xahau's definitions", () => {
  const claim = { TransactionType: "ClaimReward", Issuer: GENESIS };
  const blob = signWith(fromPackage, { ...claim, ...fills });

  it("both recipes produce the same bytes, so either is the right codec", () => {
    expect(signWith(fromDefinitions, { ...claim, ...fills })).toBe(blob);
  });

  it("verifies a ClaimReward, which xrpl.js cannot read at all", () => {
    expect(() => decode(blob)).toThrow();
    const r = checkSignedTx(claim, blob, { account: W.classicAddress, codec: fromPackage });
    expect(r).toMatchObject({ ok: true, lastLedgerSequence: 1000 });
    expect(checkSignedTx(claim, blob, { codec: fromDefinitions })).toMatchObject({ ok: true });
  });

  it("fails the same blob through the default codec, and says what to do", () => {
    const r = checkSignedTx(claim, blob, { account: W.classicAddress });
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("Xahau codec") });
  });

  it("the transaction ID is the ledger's: SHA-512Half of TXN and the blob", () => {
    const r = checkSignedTx(claim, blob, { codec: fromPackage });
    if (!r.ok) throw new Error(r.reason);
    const id = createHash("sha512").update(Buffer.concat([Buffer.from("54584E00", "hex"), Buffer.from(blob, "hex")])).digest("hex").slice(0, 64).toUpperCase();
    expect(r.hash).toBe(id);
    expect(r.hash).toBe(signedTxId(blob));
  });

  it("still checks everything it checked before: the signature, the account, what the site asked for", () => {
    const tampered = (over: Record<string, unknown>) => fromPackage.encode({ ...fromPackage.decode(blob), ...over });
    expect(checkSignedTx(claim, tampered({ Fee: "13" }), { codec: fromPackage })).toMatchObject({ ok: false, reason: "signature does not verify" });
    expect(checkSignedTx(claim, blob, { account: DEST, codec: fromPackage })).toMatchObject({ ok: false, reason: "signed for a different account" });
    expect(checkSignedTx({ ...claim, Issuer: DEST }, blob, { codec: fromPackage })).toMatchObject({ ok: false, reason: "the wallet changed Issuer" });
    expect(checkSignedTx({ ...claim, Flags: 1 }, blob, { codec: fromPackage })).toMatchObject({ ok: false, reason: "the wallet changed Flags" });
    const extra = signWith(fromPackage, { ...claim, ...fills, SourceTag: 7 });
    expect(checkSignedTx(claim, extra, { codec: fromPackage })).toMatchObject({ ok: false, reason: "the wallet added SourceTag" });
  });

  it("number 47 is URITokenBuy on Xahau and XChainModifyBridge on the XRP Ledger: the default codec must not pass it", () => {
    const buy = { TransactionType: "URITokenBuy", URITokenID: "AA".repeat(32), Amount: "1000000" };
    const bought = signWith(fromPackage, { ...buy, ...fills });
    // xrpl.js reads the blob without complaint, as another transaction. That is why a codec is a choice and not a guess.
    expect(decode(bought).TransactionType).toBe("XChainModifyBridge");
    expect(checkSignedTx(buy, bought, { codec: fromPackage })).toMatchObject({ ok: true });
    // Without the codec it fails, and the reason points at the codec and not at the wallet.
    expect(checkSignedTx(buy, bought, { account: W.classicAddress })).toMatchObject({ ok: false, reason: expect.stringContaining("Xahau codec") });
  });

  it("does not care whether a codec writes its hex in capitals", () => {
    const lower: Codec = { ...fromPackage, encode: (tx) => fromPackage.encode(tx).toLowerCase() };
    expect(checkSignedTx(claim, blob, { codec: lower })).toMatchObject({ ok: true });
    expect(checkSignedTx(claim, blob, { codec: lower })).toMatchObject({ hash: expect.stringMatching(/^[0-9A-F]{64}$/) });
  });

  it("the codec must be a codec", () => {
    expect(() => checkSignedTx(claim, blob, { codec: {} as never })).toThrow(TypeError);
    expect(() => verifySignIn("00", { origin: ORIGIN, chain: MAINNET, challenge: NONCE, codec: { decode: () => ({}) } as never })).toThrow(TypeError);
    expect(() => xrplVerified({ codec: { encode: () => "" } as never })).toThrow(TypeError);
  });
});

describe("what Xahau and the XRP Ledger share keeps working with no codec at all", () => {
  const payment = { TransactionType: "Payment", Destination: DEST, Amount: "1000000" };
  const blob = signWith(fromPackage, { ...payment, ...fills });

  it("a Payment with NetworkID 21337 verifies by default, as a request and as an invoice", () => {
    expect(checkSignedTx(payment, blob, { account: W.classicAddress })).toMatchObject({ ok: true });
    const r = checkSignedPayment(blob, { account: W.classicAddress, destination: DEST, amount: "1000000" });
    expect(r).toMatchObject({ ok: true });
  });

  it("gives the same transaction ID by every route", () => {
    const viaXrpl = checkSignedTx(payment, blob, { codec: defaultCodec });
    const viaXahau = checkSignedTx(payment, blob, { codec: fromPackage });
    const viaDefinitions = checkSignedPayment(blob, { account: W.classicAddress, destination: DEST, amount: "1000000", codec: fromDefinitions });
    if (!viaXrpl.ok || !viaXahau.ok || !viaDefinitions.ok) throw new Error("verification failed");
    expect(viaXrpl.hash).toBe(hashes.hashSignedTx(blob));
    expect(viaXahau.hash).toBe(viaXrpl.hash);
    expect(viaDefinitions.hash).toBe(viaXrpl.hash);
  });
});

describe("sign-in on Xahau", () => {
  const proof = (codec?: Codec, chain = MAINNET) => {
    const tx = signInTransaction({ address: W.classicAddress, publicKey: W.publicKey }, { origin: ORIGIN, chain, challenge: NONCE, iat: NOW / 1000 });
    return codec ? signWith(codec, tx) : W.sign(tx as never).tx_blob;
  };
  const want = (chain: string, extra: Record<string, unknown> = {}) => ({ origin: ORIGIN, chain, challenge: NONCE, now: NOW, ...extra });

  it("a proof on either Xahau chain verifies, by default and through a Xahau codec, whoever signed it", () => {
    for (const chain of [MAINNET, TESTNET]) {
      for (const blob of [proof(undefined, chain), proof(fromPackage, chain)]) {
        expect(verifySignIn(blob, want(chain)), chain).toMatchObject({ ok: true, address: W.classicAddress, masterKey: true });
        expect(verifySignIn(blob, want(chain, { codec: fromPackage })), chain).toMatchObject({ ok: true });
        expect(verifySignIn(blob, want(chain, { codec: fromDefinitions })), chain).toMatchObject({ ok: true });
      }
    }
  });

  it("is bound to the chain it was made for: a Xahau proof is no proof for the XRP Ledger", () => {
    expect(verifySignIn(proof(), want("xrpl:0"))).toMatchObject({ ok: false, reason: expect.stringContaining("chain") });
    expect(verifySignIn(proof(), want(TESTNET))).toMatchObject({ ok: false, reason: expect.stringContaining("chain") });
  });
});

describe("xrplVerified({ codec })", () => {
  const claim = { TransactionType: "ClaimReward", Issuer: GENESIS };
  const answer = (codec: Codec) => {
    const tx_blob = signWith(codec, { ...claim, ...fills });
    return { tx_blob, hash: signedTxId(tx_blob), submitted: false };
  };
  const params = { chain: MAINNET, tx_json: claim, account: W.classicAddress };

  it("lets a Xahau-only answer through, and refuses it without the codec", () => {
    const result = answer(fromPackage);
    expect(xrplVerified({ codec: fromPackage }).parseResult("xrpl_signTransaction", result, params)).toMatchObject({ hash: result.hash });
    const bare = () => xrplVerified().parseResult("xrpl_signTransaction", result, params);
    expect(bare).toThrow(ByowError);
    expect(bare).toThrow(/Xahau codec/);
  });

  it("takes a function that picks the codec by chain, so one site can serve both ledgers", () => {
    const profile = xrplVerified({ codec: (chain) => (XAHAU_CHAINS.includes(chain) ? fromPackage : undefined) });
    const result = answer(fromPackage);
    expect(profile.parseResult("xrpl_signTransaction", result, params)).toMatchObject({ hash: result.hash });
    // On the XRP Ledger the same function gives xrpl.js's codec, and an ordinary payment passes.
    const pay = { TransactionType: "Payment", Destination: DEST, Amount: "1000000" };
    const tx_blob = W.sign({ ...pay, Account: W.classicAddress, Fee: "12", Sequence: 5, LastLedgerSequence: 1000 } as never).tx_blob;
    expect(profile.parseResult("xrpl_signTransaction", { tx_blob, hash: hashes.hashSignedTx(tx_blob), submitted: false }, { chain: "xrpl:0", tx_json: pay, account: W.classicAddress })).toMatchObject({ submitted: false });
    // A function that gives back something that is not a codec is a bug in the site, and says so.
    expect(() => xrplVerified({ codec: () => ({}) as never }).parseResult("xrpl_signTransaction", result, params)).toThrow(TypeError);
  });

  it("still checks the hash the wallet reported", () => {
    const result = { ...answer(fromPackage), hash: "00".repeat(32) };
    expect(() => xrplVerified({ codec: fromPackage }).parseResult("xrpl_signTransaction", result, params)).toThrow(/hash/);
  });

  it("verifies a Xahau sign-in proof in the page", () => {
    const tx = signInTransaction({ address: W.classicAddress, publicKey: W.publicKey }, { origin: ORIGIN, chain: MAINNET, challenge: NONCE, iat: Math.floor(Date.now() / 1000) });
    const result = { address: W.classicAddress, publicKey: W.publicKey, proof: signWith(fromPackage, tx) };
    const profile = xrplVerified({ origin: ORIGIN, codec: fromPackage });
    expect(profile.parseResult("xrpl_connect", result, { chain: MAINNET, challenge: NONCE })).toMatchObject({ address: W.classicAddress });
  });
});

describe("the wallet kit on Xahau", () => {
  const pay = { TransactionType: "Payment", Destination: DEST, Amount: "2500000" };
  const ctx = { origin: ORIGIN, originProof: "browser", carrier: "window", signal: new AbortController().signal } as never;

  async function sign(chain: string, networkId?: number) {
    const shown: { fee: string; rows: { label: string; value: string }[] }[] = [];
    const described: string[] = [];
    const network: XrplNetwork = { fill: async () => ({ Fee: "12", Sequence: 5, LastLedgerSequence: 5000, ledgerIndex: 4900, ...(networkId === undefined ? {} : { NetworkID: networkId }) }) };
    const { handlers } = xrplHandlers({
      signer: seedSigner("sEdTM1uX8pu2do5XvTnutH6HsouMaM2", [chain]),
      network,
      review: { connect: async () => true, sign: async (v) => (shown.push(v), true) },
      describe: (_tx, c) => (described.push(c), undefined),
    });
    const result = (await handlers.xrpl_signTransaction!({ chain, tx_json: pay }, ctx)) as { tx_blob: string };
    return { shown: shown[0]!, described, result };
  }

  it("shows the fee and the amount in XAH, and gives a custom describe the chain", async () => {
    const { shown, described } = await sign(MAINNET, 21337);
    expect(shown.fee).toBe("0.000012 XAH");
    expect(shown.rows.find((r) => r.label === "Amount")?.value).toBe("2.5 XAH");
    expect(described).toEqual([MAINNET]);
  });

  it("signs a Xahau Payment with the NetworkID the network supplied, and the site's check accepts the fill", async () => {
    const { result } = await sign(MAINNET, 21337);
    expect(decode(result.tx_blob)).toMatchObject({ NetworkID: 21337, Destination: DEST });
    expect(checkSignedTx(pay, result.tx_blob)).toMatchObject({ ok: true });
  });

  it("fills NetworkID on Xahau even when the site set Sequence, Fee and LastLedgerSequence itself, and on no other chain", async () => {
    const full = { ...pay, Sequence: 9, Fee: "12", LastLedgerSequence: 5000 };
    const signWith = async (chain: string) => {
      const fill = vi.fn(async () => ({ Fee: "12", Sequence: 5, LastLedgerSequence: 5000, ledgerIndex: 4900 }));
      // The kit's own policy refuses a site-set fee or sequence, so this wallet brings a renderer that takes them.
      const { handlers } = xrplHandlers({ signer: seedSigner("sEdTM1uX8pu2do5XvTnutH6HsouMaM2", [chain]), network: { fill }, review: { connect: async () => true, sign: async () => true }, describe: () => [{ label: "Payment", value: "shown" }] });
      const r = (await handlers.xrpl_signTransaction!({ chain, tx_json: full }, ctx)) as { tx_blob: string };
      return { tx: decode(r.tx_blob), fill };
    };
    const xahau = await signWith(MAINNET);
    expect(xahau.tx).toMatchObject({ NetworkID: 21337, Sequence: 9 });
    expect(xahau.fill).not.toHaveBeenCalled();
    expect((await signWith("xrpl:1")).tx).not.toHaveProperty("NetworkID");
    expect((await signWith("xrpl:0")).tx).not.toHaveProperty("NetworkID");
  });

  it("signs the NetworkID a site set when it is the chain's own, and refuses another's, from a site or from an adapter", async () => {
    const own = { ...pay, NetworkID: 21337 };
    const { handlers } = xrplHandlers({ signer: seedSigner("sEdTM1uX8pu2do5XvTnutH6HsouMaM2", [MAINNET]), network: { fill: async () => ({ Fee: "12", Sequence: 5, LastLedgerSequence: 5000, ledgerIndex: 4900 }) }, review: { connect: async () => true, sign: async () => true }, describe: () => [{ label: "Payment", value: "shown" }] });
    expect(decode(((await handlers.xrpl_signTransaction!({ chain: MAINNET, tx_json: own }, ctx)) as { tx_blob: string }).tx_blob)).toMatchObject({ NetworkID: 21337 });
    // Whatever the wallet's own screen can explain: test money on the screen would be real money on the other network.
    await expect(handlers.xrpl_signTransaction!({ chain: MAINNET, tx_json: { ...pay, NetworkID: 21338 } }, ctx)).rejects.toThrow(/NetworkID/);
    const wrong = xrplHandlers({ signer: seedSigner("sEdTM1uX8pu2do5XvTnutH6HsouMaM2", [MAINNET]), network: { fill: async () => ({ Fee: "12", Sequence: 5, LastLedgerSequence: 5000, ledgerIndex: 4900, NetworkID: 1 }) }, review: { connect: async () => true, sign: async () => true } });
    await expect(wrong.handlers.xrpl_signTransaction!({ chain: MAINNET, tx_json: pay }, ctx)).rejects.toThrow(/could not prepare/);
  });

  it("the default review takes a site's NetworkID only when it is the chain's own", () => {
    expect(() => describeTx({ ...pay, NetworkID: 21337 }, MAINNET)).not.toThrow();
    expect(() => describeTx({ ...pay, NetworkID: 21338 }, MAINNET)).toThrow(/NetworkID/);
    expect(() => describeTx({ ...pay, NetworkID: 21337 }, "xrpl:0")).toThrow(/NetworkID/);
    expect(() => describeTx({ ...pay, NetworkID: 1 }, "xrpl:1")).toThrow(/NetworkID/);
    expect(() => describeTx({ ...pay, NetworkID: 21337 })).toThrow(/NetworkID/);
  });

  it("still says XRP on the XRP Ledger", async () => {
    const { shown } = await sign("xrpl:1");
    expect(shown.fee).toBe("0.000012 XRP");
    expect(shown.rows.find((r) => r.label === "Amount")?.value).toBe("2.5 XRP");
  });
});
