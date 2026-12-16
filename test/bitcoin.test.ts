// Bitcoin: signed messages against BIP-322's official vectors, and a wallet on the kit with each kind of one-key address.
// Transactions it signs have also been run through Bitcoin Core itself: experiments/chains.
import { createHash } from "node:crypto";
import { NETWORK, OutScript, RawTx, SigHash, TEST_NETWORK, Transaction, p2pkh, p2sh, p2tr, p2wpkh, p2wsh, p2ms, WIF } from "@scure/btc-signer";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fromBase64, toBase64 } from "../src/base64.js";
import { ByowWallet, newChallenge, verifyAccount } from "../src/index.js";
import { signInText } from "../src/signin.js";
import { createWalletCore, type Review, type SignView } from "../src/wallet/index.js";
import { BITCOIN, BITCOIN_CHAINS, BITCOIN_SIGNET, BITCOIN_TESTNET4, parseAddress, scriptAddress } from "../src/bitcoin/address.js";
import { fullSignature, hash160, readMessage, segwitHash, toSign, toSpendId } from "../src/bitcoin/bip322.js";
import { bitcoin, combinePsbts, readPsbt, type BitcoinPsbtResult, type BitcoinSendResult } from "../src/bitcoin/profile.js";
import { psbtBytes, psbtMaps } from "../src/bitcoin/psbt.js";
import { esploraNetwork, keySigner, type AddressKind } from "../src/bitcoin/signer.js";
import { bitcoinVerified, checkPayment, checkSignedPsbt, checkSignedTransfer, keyMatches, verifyMessage, verifySignIn } from "../src/bitcoin/verify.js";
import { bitcoinHandlers, formatSats, type BitcoinNetwork, type BitcoinSigner, type BitcoinWalletOptions, type Coin } from "../src/bitcoin/wallet.js";
import basic from "./fixtures/bip322-basic.json" with { type: "json" };
import generated from "./fixtures/bip322-generated.json" with { type: "json" };
import { ask, direct } from "./support/evm.js";

const CHAIN = BITCOIN_TESTNET4;
const SITE = "https://site.example";
const NONCE = "nonce0123456789abcdef";
const KEY = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318"; // published: holds nothing
const OTHER_KEY = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const KINDS: AddressKind[] = ["segwit", "taproot", "nested"];
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const bytes = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));
const addressOf = async (key: string, kind: AddressKind = "segwit", chain = CHAIN) => (await keySigner(key, [chain], kind).getAccount(chain)).address;
const SHOP = p2wpkh(secp256k1.getPublicKey(bytes("11".repeat(32))), TEST_NETWORK).address!;
const code = (r: any) => r.error?.code;
const E = { bad_params: -32602, internal: -32603, user_rejected: 4001, wrong_account: 4101, unsupported_chain: 4300, unsupported_tx: 4301, unsupported_method: -32601, expired: 4302 };

describe("addresses", () => {
  it("belong to one kind of network, have one spelling, and may come in a QR code's capitals", () => {
    const main = "bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l";
    expect(parseAddress(main, BITCOIN)?.address).toBe(main);
    expect(parseAddress(main.toUpperCase(), BITCOIN)?.address).toBe(main);
    for (const bad of [main.replace("bc1q9", "bc1Q9"), main.slice(0, -1) + "m", main + "q", ` ${main}`, "", "bc1", null, 5, SHOP]) expect(parseAddress(bad, BITCOIN), String(bad)).toBeNull();
    expect(parseAddress(main, CHAIN)).toBeNull();
    for (const chain of [CHAIN, BITCOIN_SIGNET]) expect(parseAddress(SHOP, chain)?.address).toBe(SHOP); // the test networks share theirs
    expect(parseAddress("1BitcoinEaterAddressDontSendf59kuE", BITCOIN)?.lock.type).toBe("pkh");
    expect(parseAddress(main, "bip122:constructor")).toBeNull();
  });

  it("chains are named by the first 32 digits of their first block's hash", () => {
    for (const id of Object.keys(BITCOIN_CHAINS)) expect(id).toMatch(/^bip122:[0-9a-f]{32}$/);
  });
});

describe("signed messages: BIP-322's own vectors", () => {
  it("builds the two transactions the standard builds", () => {
    for (const v of basic.tx_hashes) {
      const a = parseAddress(v.address, BITCOIN)!;
      expect(hex(toSpendId(v.message, a.script))).toBe(Buffer.from(v.to_spend_tx_hash, "hex").toString("hex"));
      expect(toSign(v.message, a.script).id).toBe(v.to_sign_tx_hash);
    }
  });

  const single = new Set(["p2wpkh", "p2tr", "p2pkh", "p2sh-p2wpkh"]);
  it("accepts every valid signature by a one-key address, and answers 'cannot tell' for every other address", () => {
    let yes = 0;
    for (const v of [...basic.simple, ...generated.simple, ...generated.full] as any[]) {
      const a = parseAddress(v.address, BITCOIN)!;
      for (const s of v.bip322_signatures) {
        const r = readMessage(a, v.message, s);
        if (single.has(v.type)) {
          const locked = v.lock_time || v.sequence;
          expect(r, v.type).toEqual(locked ? { ok: true, from: { lockTime: v.lock_time, sequence: v.sequence } } : { ok: true });
          expect(verifyMessage(v.address, v.message, s, { chain: BITCOIN }).ok, v.type).toBe(!locked); // a signature for later is not one for now
          yes++;
        } else expect(r, v.type).toEqual({ ok: false, reason: "this check does not read multisig and script addresses" });
      }
    }
    expect(yes).toBe(11);
  });

  it("refuses every invalid one, and proofs of funds, which are something else", () => {
    for (const v of [...basic.error, ...generated.error] as any[]) expect(verifyMessage(v.address, v.message, v.signature, { chain: BITCOIN }).ok, v.description).toBe(false);
    for (const v of generated.proof_of_funds as any[]) for (const s of v.bip322_signatures) expect(verifyMessage(v.address, v.message, s, { chain: BITCOIN }).ok).toBe(false);
  });

  it("any changed character of a signature breaks it, and nothing throws", () => {
    const v = basic.simple[0]!;
    const s = v.bip322_signatures[0]!;
    for (let i = 3; i < s.length; i++) expect(verifyMessage(v.address, v.message, s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1), { chain: BITCOIN }).ok, `character ${i}`).toBe(false);
    for (const junk of ["", "smp", "ful", "pof", "smpAA==", "fulAAAA", null, 5, "x".repeat(30_000)]) expect(verifyMessage(v.address, v.message, junk as never, { chain: BITCOIN }).ok, String(junk).slice(0, 10)).toBe(false);
  });

  it("accepts the signmessage of old wallets for the old addresses, and for those only", () => {
    const key = bytes(KEY);
    const pub = secp256k1.getPublicKey(key);
    const old = p2pkh(pub, NETWORK).address!;
    const body = (m: string) => Buffer.concat([Buffer.from("\x18Bitcoin Signed Message:\n"), Buffer.from([m.length]), Buffer.from(m)]);
    const sha = (b: Uint8Array) => new Uint8Array(createHash("sha256").update(b).digest());
    const hash = sha(sha(body("hello")));
    const r = secp256k1.sign(hash, key, { prehash: false, format: "recovered" });
    const compact = toBase64(Uint8Array.of(27 + r[0]! + 4, ...r.subarray(1)));
    expect(verifyMessage(old, "hello", compact, { chain: BITCOIN })).toEqual({ ok: true });
    expect(verifyMessage(old, "hullo", compact, { chain: BITCOIN }).ok).toBe(false);
    expect(verifyMessage(p2wpkh(pub, NETWORK).address!, "hello", compact, { chain: BITCOIN }).ok).toBe(false); // the standard says not to
    expect(verifyMessage(old, "hello", toBase64(new Uint8Array(65)), { chain: BITCOIN }).ok).toBe(false);
  });

  it("the reference signer's addresses are the ones the library makes for the same key", async () => {
    const pub = secp256k1.getPublicKey(bytes(KEY));
    expect(await addressOf(KEY, "segwit", BITCOIN)).toBe(p2wpkh(pub, NETWORK).address);
    expect(await addressOf(KEY, "taproot", BITCOIN)).toBe(p2tr(pub.subarray(1), undefined, NETWORK).address);
    expect(await addressOf(KEY, "nested", BITCOIN)).toBe(p2sh(p2wpkh(pub, NETWORK), NETWORK).address);
    // and BIP-322's keys give BIP-322's addresses
    for (const v of basic.simple.filter((x) => x.type === "p2wpkh")) expect(await addressOf(hex(WIF(NETWORK).decode(v.private_keys[0]!)), "segwit", BITCOIN)).toBe(v.address);
  });
});
// ---------------------------------------------------------------------------------------------

/** Transactions that made coins for this address: 60,000, 50,000 and 9,000 satoshis. A coin is only as real as the one that made it. */
const made = (address: string, values = [60_000n, 50_000n, 9_000n]) =>
  values.map((value, vout) => {
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: "ab".repeat(32), index: vout, witnessUtxo: { script: parseAddress(SHOP, CHAIN)!.script, amount: 1_000_000n } });
    for (let i = 0; i < vout; i++) tx.addOutputAddress(SHOP, 1_000n, TEST_NETWORK);
    tx.addOutput({ script: parseAddress(address, address.startsWith("bc1") || address.startsWith("3") ? BITCOIN : CHAIN)!.script, amount: value });
    return { coin: { txid: tx.id, vout, value } satisfies Coin, raw: hex(tx.unsignedTx) };
  });
const network = (o: Partial<BitcoinNetwork> = {}): BitcoinNetwork => {
  const known = new Map<string, string>();
  return {
    coins: async (_chain, address) => made(address).map(({ coin, raw }) => (known.set(coin.txid, raw), coin)),
    feeRate: async () => 2.4,
    transaction: async (_chain, txid) => known.get(txid) ?? "",
    ...o,
  };
};
/** As a real wallet has it: one key for bitcoin, and another for the test networks. */
const REAL_KEY = "22".repeat(32); // anybody's
const signerOf = (kind?: AddressKind): BitcoinSigner => {
  const [real, test] = [keySigner(REAL_KEY, [BITCOIN], kind), keySigner(KEY, [CHAIN], kind)];
  const on = (chain: string) => (chain === BITCOIN ? real : test);
  return { chains: [CHAIN, BITCOIN], getAccount: (chain) => on(chain).getAccount(chain), sign: (hash, algorithm, what) => on(what.chain).sign(hash, algorithm, what) };
};

function wallet(o: Partial<BitcoinWalletOptions> & { approve?: boolean; kind?: AddressKind; noNetwork?: boolean } = {}) {
  const shown: SignView[] = [];
  const review: Review = { connect: async () => o.approve ?? true, sign: async (v) => (shown.push(v), o.approve ?? true) };
  const core = createWalletCore({ info: { name: "Bitcoin Wallet" }, ...bitcoinHandlers({ signer: signerOf(o.kind), review, ...(o.noNetwork ? {} : { network: network() }), ...o }) });
  return { core, shown };
}
const site = (core: Parameters<typeof direct>[0]) => new ByowWallet(direct(core, SITE), { profiles: [bitcoinVerified({ origin: SITE })] });

describe.each(KINDS)("a site and a %s wallet that have never heard of each other", (kind) => {
  it("signs in with one approval, and the server proves the address", async () => {
    const challenge = newChallenge();
    const account = JSON.parse(JSON.stringify(await site(wallet({ kind }).core).connect({ chains: [BITCOIN, CHAIN], challenge })));
    expect(account).toMatchObject({ chain: BITCOIN, address: await addressOf(REAL_KEY, kind, BITCOIN), publicKey: expect.stringMatching(/^0[23]/) });
    const o = { profiles: [bitcoinVerified({ origin: SITE })], chains: [BITCOIN], challenge };
    expect(await verifyAccount(account, o)).toMatchObject({ ok: true, address: account.address });
    expect((await verifyAccount(account, { ...o, challenge: newChallenge() })).ok).toBe(false);
    expect((await verifyAccount({ ...account, address: await addressOf(OTHER_KEY, kind, BITCOIN) }, o)).ok).toBe(false);
    expect((await verifyAccount({ ...account, publicKey: "02" + "11".repeat(32) }, o)).ok).toBe(false);
  });

  it("signs a message the site can check, in any language", async () => {
    for (const message of ["gm", "", "測試 😀\nsecond line"]) {
      const r = await site(wallet({ kind }).core).request<{ address: string; signature: string }>("bip122_signMessage", { chain: CHAIN, message });
      expect(r.signature.slice(0, 3)).toBe(kind === "nested" ? "ful" : "smp");
      expect(verifyMessage(r.address, message, r.signature, { chain: CHAIN }).ok).toBe(true);
      expect(verifyMessage(r.address, message + "!", r.signature, { chain: CHAIN }).ok).toBe(false);
    }
  });

  it("pays: the site names an address and an amount, and the wallet does the rest", async () => {
    const { core, shown } = wallet({ kind });
    const r = await site(core).request<BitcoinSendResult>("bip122_sendTransfer", { chain: CHAIN, recipients: [{ address: SHOP, amount: 70_000n }] });
    expect(r).toMatchObject({ submitted: false, verified: true, txid: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const tx = Transaction.fromRaw(bytes(r.tx!));
    const me = await addressOf(KEY, kind);
    const outs = Array.from({ length: tx.outputsLength }, (_, i) => [tx.getOutputAddress(i, TEST_NETWORK), tx.getOutput(i).amount] as const);
    expect(outs).toContainEqual([SHOP, 70_000n]);
    expect(outs.filter(([a]) => a !== SHOP).every(([a]) => a === me)).toBe(true); // the rest comes back
    const spentNow = Array.from({ length: tx.inputsLength }, (_, i) => made(me).find((c) => c.coin.txid === hex(tx.getInput(i).txid!))!.coin.value).reduce((a, b) => a + b, 0n);
    const fee = spentNow - outs.reduce((n, [, v]) => n + v!, 0n);
    expect(shown[0]!.fee).toBe(formatSats(fee, CHAIN));
    expect(Number(fee) / tx.vsize).toBeGreaterThan(2.9); // the network asked for 2.4, rounded up to 3 whole satoshis
    expect(Number(fee) / tx.vsize).toBeLessThan(3.5);
    expect(shown[0]!.rows).toEqual([{ label: "Action", value: "Send a payment" }, { label: "To", value: SHOP }, { label: "Amount", value: "0.0007 tBTC" }, { label: "Network", value: "Bitcoin Testnet4" }]);
  });

  it("signs a PSBT the site built, its own inputs and no others, and nothing in it changes", async () => {
    const me = parseAddress(await addressOf(KEY, kind), CHAIN)!;
    const them = parseAddress(await addressOf(OTHER_KEY, "segwit"), CHAIN)!;
    const build = (shared: boolean) => {
      const tx = new Transaction();
      tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: me.script, amount: 60_000n } });
      if (shared) tx.addInput({ txid: "dd".repeat(32), index: 3, witnessUtxo: { script: them.script, amount: 40_000n } });
      tx.addOutputAddress(SHOP, shared ? 95_000n : 50_000n, TEST_NETWORK);
      tx.addOutput({ script: me.script, amount: 4_000n });
      return toBase64(tx.toPSBT());
    };
    const alone = await site(wallet({ kind }).core).request<BitcoinPsbtResult>("bip122_signPsbt", { chain: CHAIN, psbt: build(false), account: me.address });
    expect(alone).toMatchObject({ submitted: false, tx: expect.any(String), txid: expect.any(String) });
    expect(checkSignedPsbt(build(false), alone, { chain: CHAIN, account: me.address })).toEqual({ ok: true });

    const { core, shown } = wallet({ kind });
    const half = await site(core).request<BitcoinPsbtResult>("bip122_signPsbt", { chain: CHAIN, psbt: build(true), account: me.address });
    expect(half.tx).toBeUndefined(); // somebody else has not signed yet
    expect(shown[0]!.rows.map((r) => `${r.label}: ${r.value}`)).toEqual(["Action: Sign a Bitcoin transaction", "You spend: 0.0006 tBTC", "Others spend: 0.0004 tBTC", `To: ${SHOP}`, "Amount: 0.00095 tBTC", "Back to you: 0.00004 tBTC", "Network: Bitcoin Testnet4"]);
    expect(shown[0]!.fee).toBe("0.00001 tBTC");
    const theirs = createWalletCore({ info: { name: "Other", chains: [CHAIN] }, ...bitcoinHandlers({ signer: keySigner(OTHER_KEY, [CHAIN]), review: { connect: async () => true, sign: async () => true } }) });
    const both = await site(theirs).request<BitcoinPsbtResult>("bip122_signPsbt", { chain: CHAIN, psbt: half.psbt, account: them.address });
    expect(both.tx).toBeDefined(); // and now it is finished
    expect(checkSignedPsbt(build(true), both, { chain: CHAIN, account: me.address })).toEqual({ ok: true });
    // Signed apart and put together, it is the same transaction.
    const apart = await site(theirs).request<BitcoinPsbtResult>("bip122_signPsbt", { chain: CHAIN, psbt: build(true), account: them.address });
    const whole = readPsbt(combinePsbts([half.psbt, apart.psbt]))!;
    expect(checkSignedPsbt(build(true), { psbt: toBase64(whole.toPSBT()) }, { chain: CHAIN })).toEqual({ ok: true }); // both, so nobody in particular
  });
});

describe("verifySignIn", () => {
  const proofBy = async (key: string, over: object = {}) => {
    const address = await addressOf(KEY);
    const message = signInText({ origin: SITE, blockchain: "Bitcoin", address, reference: CHAIN.slice(7), challenge: NONCE, issuedAt: new Date().toISOString(), ...over });
    // Signed by whichever key, as if it were the address's: straight from the signer, past the kit's own checks.
    const a = parseAddress(address, CHAIN)!;
    const pub = secp256k1.getPublicKey(bytes(key));
    const tx = toSign(message, a.script);
    const hash = tx.preimageWitnessV0(0, OutScript.encode({ type: "pkh", hash: (a.lock as { hash: Uint8Array }).hash } as never), SigHash.ALL, 0n);
    const sig = Uint8Array.of(...secp256k1.Signature.fromBytes(secp256k1.sign(hash, bytes(key), { prehash: false })).toBytes("der"), 1);
    return { message, signature: "smp" + toBase64(Uint8Array.of(2, sig.length, ...sig, pub.length, ...pub)) };
  };
  const want = (over: object = {}) => ({ origin: SITE, chain: CHAIN, challenge: NONCE, ...over });

  it("proves the address for this site, chain and nonce, and nothing else", async () => {
    expect(verifySignIn(await proofBy(KEY), want())).toMatchObject({ ok: true, address: await addressOf(KEY) });
    for (const over of [{ origin: "https://evil.example" }, { chain: BITCOIN_SIGNET }, { chain: BITCOIN }, { challenge: "othernonce123" }, { challenge: undefined }, { now: Date.now() + 3_600_000 }]) expect(verifySignIn(await proofBy(KEY), want(over)).ok, JSON.stringify(over)).toBe(false);
  });

  it("SECURITY: a stranger's valid signature with the stranger's key is not you", async () => {
    expect(verifySignIn(await proofBy(OTHER_KEY), want())).toEqual({ ok: false, reason: "the signature does not verify" });
  });

  it("SECURITY: your own good proof beside somebody else's address signs you in as nobody", async () => {
    const me = { chain: CHAIN, address: await addressOf(KEY), proof: await proofBy(KEY) };
    const server = { profiles: [bitcoinVerified({ origin: SITE })], chains: [CHAIN], challenge: NONCE };
    expect(await verifyAccount(me, server)).toMatchObject({ ok: true, address: me.address });
    expect(await verifyAccount({ ...me, address: await addressOf(OTHER_KEY) }, server)).toMatchObject({ ok: false, reason: expect.stringContaining("different address than the one returned") });
  });

  it("SECURITY: nor for an address that shows only the hash of its key: the key a signature brings has to be that one", () => {
    const message = "gm";
    const by = (key: string, kind: "nested" | "old", highS = false) => {
      const [pub, owner] = [secp256k1.getPublicKey(bytes(key)), secp256k1.getPublicKey(bytes(KEY))];
      const address = kind === "nested" ? p2sh(p2wpkh(owner, NETWORK), NETWORK).address! : p2pkh(owner, NETWORK).address!;
      const tx = toSign(message, parseAddress(address, BITCOIN)!.script);
      const sign = (hash: Uint8Array) => {
        const s = secp256k1.Signature.fromBytes(secp256k1.sign(hash, bytes(key), { prehash: false }));
        return Uint8Array.of(...(highS ? new secp256k1.Signature(s.r, secp256k1.Point.Fn.ORDER - s.s) : s).toBytes("der"), SigHash.ALL);
      };
      if (kind === "nested") tx.updateInput(0, { finalScriptSig: Uint8Array.of(22, 0, 20, ...hash160(pub)), finalScriptWitness: [sign(segwitHash(tx, 0, hash160(pub), 0n)), pub] }, true);
      else {
        const signature = sign((tx as any).preimageLegacy(0, parseAddress(address, BITCOIN)!.script, SigHash.ALL));
        tx.updateInput(0, { finalScriptSig: Uint8Array.of(signature.length, ...signature, pub.length, ...pub) }, true);
      }
      return verifyMessage(address, message, fullSignature(tx), { chain: BITCOIN }).ok;
    };
    for (const kind of ["nested", "old"] as const) {
      expect(by(KEY, kind), kind).toBe(true);
      expect(by(OTHER_KEY, kind), kind).toBe(false); // a perfect signature, by somebody else
      expect(by(KEY, kind, true), kind).toBe(false); // the spelling the network does not pass on
    }
  });

  it("never throws at what a visitor sends", async () => {
    const good = await proofBy(KEY);
    for (const junk of [null, 5, "x", {}, { message: "a\nb", signature: "c" }, { ...good, signature: 5 }, { ...good, message: good.message + " " }]) expect(verifySignIn(junk, want()).ok).toBe(false);
  });
});

describe("what the site checks", () => {
  it("a transfer pays everyone exactly, and two payments to one address take two outputs", async () => {
    const recipients = [{ address: SHOP, amount: "1000" }, { address: SHOP, amount: "1000" }, { address: await addressOf(OTHER_KEY), amount: "2000" }];
    const r = (await ask(wallet().core, "bip122_sendTransfer", { chain: CHAIN, recipients })).result;
    const check = (rs: object[], tx = r.tx) => checkSignedTransfer(rs as never, tx, { chain: CHAIN });
    expect(check(recipients)).toEqual({ ok: true, txid: r.txid });
    expect(check([...recipients, { address: SHOP, amount: "1000" }]).ok).toBe(false);
    expect(check([{ address: SHOP, amount: "1001" }]).ok).toBe(false);
    expect(check([{ address: "nope", amount: "1000" }]).ok).toBe(false);
    for (const junk of ["", "zz", "00", r.tx.slice(0, -2)]) expect(check(recipients, junk).ok).toBe(false);
    const unsigned = hex(Transaction.fromRaw(bytes(r.tx)).unsignedTx);
    expect(check(recipients, unsigned)).toMatchObject({ ok: false, reason: "the transaction is not signed" });
  });

  it("a wallet that answers with another transaction, another id, or nothing it signed is refused", async () => {
    const params = { chain: CHAIN, recipients: [{ address: SHOP, amount: "5000" }] };
    const good = (await ask(wallet().core, "bip122_sendTransfer", params)).result;
    const other = (await ask(wallet().core, "bip122_sendTransfer", { chain: CHAIN, recipients: [{ address: SHOP, amount: "4000" }] })).result;
    const run = (r: object) => () => bitcoinVerified({ origin: SITE }).parseResult("bip122_sendTransfer", r, params);
    expect(run(good)()).toMatchObject({ verified: true });
    expect(run({ txid: good.txid, submitted: true })()).toEqual({ txid: good.txid, submitted: true, verified: false });
    for (const bad of [other, { ...good, txid: other.txid }, { txid: good.txid, submitted: false }, { ...good, tx: "00" }, null]) expect(run(bad as never)).toThrow(expect.objectContaining({ code: "invalid_response" }));
  });

  it("a PSBT that comes back changed, unsigned, or signed by somebody else is refused", async () => {
    const me = parseAddress(await addressOf(KEY), CHAIN)!;
    const build = (amount: bigint) => {
      const tx = new Transaction();
      tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: me.script, amount: 60_000n } });
      tx.addOutputAddress(SHOP, amount, TEST_NETWORK);
      return toBase64(tx.toPSBT());
    };
    const signed = async (psbt: string) => (await ask(wallet().core, "bip122_signPsbt", { chain: CHAIN, psbt })).result as BitcoinPsbtResult;
    const asked = build(50_000n);
    const good = await signed(asked);
    const check = (answer: object, account = me.address) => checkSignedPsbt(asked, answer as never, { chain: CHAIN, account });
    expect(check(good).ok).toBe(true);
    expect(check(await signed(build(49_000n)))).toMatchObject({ ok: false, reason: "the wallet changed the transaction" });
    expect(check({ psbt: asked })).toMatchObject({ ok: false, reason: "input 0 is not signed by this account" });
    expect(check(good, await addressOf(OTHER_KEY))).toMatchObject({ ok: false, reason: "none of the inputs is this account's" });
    expect(check({ ...good, txid: "00".repeat(32) })).toMatchObject({ ok: false, reason: expect.stringMatching(/txid/) });
    const { tx, txid } = await signed(build(49_000n));
    expect(check({ ...good, tx }).ok).toBe(false);
    expect(check({ ...good, tx, txid })).toMatchObject({ ok: false, reason: "the finished transaction is not the one that was asked for" }); // the right PSBT beside another transaction
    expect(check({ psbt: "nope" }).ok).toBe(false);
    // With nobody named, it is still checked that the transaction is the one that was asked for.
    const profile = bitcoinVerified({ origin: SITE });
    expect(profile.parseResult("bip122_signPsbt", good, { chain: CHAIN, psbt: asked })).toMatchObject({ txid: good.txid });
    const changed = await signed(build(49_000n));
    expect(() => profile.parseResult("bip122_signPsbt", changed, { chain: CHAIN, psbt: asked })).toThrow(/changed the transaction/);
  });

  it("a message signed by an address other than the one that was asked for is refused, however good the signature", async () => {
    const theirs = (await ask(wallet().core, "bip122_signMessage", { chain: CHAIN, message: "gm" })).result;
    const parse = (account?: string) => bitcoinVerified({ origin: SITE }).parseResult("bip122_signMessage", theirs, { chain: CHAIN, message: "gm", ...(account ? { account } : {}) });
    expect(parse()).toEqual(theirs);
    expect(parse(theirs.address)).toEqual(theirs);
    const another = await addressOf(OTHER_KEY);
    expect(() => parse(another)).toThrow(/different address/);
  });

  it("a public key has to be the address's", async () => {
    for (const kind of KINDS) {
      const { address, publicKey } = await keySigner(KEY, [CHAIN], kind).getAccount(CHAIN);
      expect(keyMatches(parseAddress(address, CHAIN)!, publicKey, CHAIN), kind).toBe(true);
      expect(keyMatches(parseAddress(address, CHAIN)!, hex(secp256k1.getPublicKey(bytes(OTHER_KEY))), CHAIN), kind).toBe(false);
    }
  });
});

describe("what the kit refuses, and what it never says", () => {
  const psbt = async (edit: (tx: Transaction, me: Uint8Array) => void = () => {}, o: object = {}) => {
    const me = parseAddress(await addressOf(KEY), CHAIN)!;
    const tx = new Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true, ...o });
    edit(tx, me.script);
    if (!tx.inputsLength) tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: me.script, amount: 60_000n } });
    if (!tx.outputsLength) tx.addOutputAddress(SHOP, 59_000n, TEST_NETWORK);
    return toBase64(tx.toPSBT());
  };
  const sign = async (p: string, o: Parameters<typeof wallet>[0] = {}) => {
    const w = wallet(o);
    return { r: await ask(w.core, "bip122_signPsbt", { chain: CHAIN, psbt: p }), shown: w.shown };
  };

  it("refuses malformed and foreign requests before any UI", async () => {
    const w = wallet();
    const pay = (r: object | object[]) => ({ chain: CHAIN, recipients: Array.isArray(r) ? r : [r] });
    const cases: [string, object, number][] = [
      ["bip122_connect", { chain: BITCOIN_SIGNET }, E.unsupported_chain],
      ["bip122_connect", { chain: CHAIN, challenge: "has-a-dash" }, E.bad_params],
      ["bip122_sendTransfer", pay([]), E.bad_params],
      ["bip122_sendTransfer", pay({ address: "bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l", amount: "1000" }), E.bad_params], // a mainnet address on a test network
      ["bip122_sendTransfer", pay({ address: SHOP, amount: "0" }), E.bad_params],
      ["bip122_sendTransfer", pay({ address: SHOP, amount: "0.5" }), E.bad_params],
      ["bip122_sendTransfer", pay({ address: SHOP, amount: 1000 }), E.bad_params],
      ["bip122_sendTransfer", pay({ address: SHOP, amount: "2100000000000001" }), E.bad_params],
      ["bip122_sendTransfer", pay({ address: SHOP, amount: "1000", label: "hidden from the user" }), E.bad_params],
      ["bip122_sendTransfer", pay({ address: SHOP, amount: "293" }), E.unsupported_tx], // nodes pass on 294 and up to this kind of address
      ["bip122_signPsbt", { chain: CHAIN, psbt: "nope" }, E.bad_params],
      ["bip122_signPsbt", { chain: CHAIN, psbt: await psbt(), submit: 1 }, E.bad_params],
      ["bip122_signMessage", { chain: CHAIN }, E.bad_params],
      ["bip122_signMessage", { chain: CHAIN, message: "x", account: "nope" }, E.bad_params],
    ];
    for (const [method, params, want] of cases) expect(code(await ask(w.core, method, params)), JSON.stringify(params).slice(0, 120)).toBe(want);
    expect(w.shown).toEqual([]);
  });

  it("signs only when the signature covers everything: any other kind could be reused for another transaction", async () => {
    for (const sighashType of [SigHash.NONE, SigHash.SINGLE, SigHash.ALL_ANYONECANPAY, SigHash.SINGLE_ANYONECANPAY]) {
      const { r, shown } = await sign(await psbt((tx, me) => tx.addInput({ txid: "aa".repeat(32), index: 0, sighashType, witnessUtxo: { script: me, amount: 60_000n } })));
      expect(code(r), String(sighashType)).toBe(E.unsupported_tx);
      expect(shown).toEqual([]);
    }
  });

  it("refuses a PSBT that hides what it spends, pays out more than it takes, or burns a fortune in fees", async () => {
    expect(code((await sign(await psbt((tx) => tx.addInput({ txid: "aa".repeat(32), index: 0 })))).r)).toBe(E.bad_params);
    expect(code((await sign(await psbt((tx) => tx.addOutputAddress(SHOP, 60_001n, TEST_NETWORK)))).r)).toBe(E.bad_params);
    const { r, shown } = await sign(await psbt((tx, me) => (tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: me, amount: 1_000_000n } }), tx.addOutputAddress(SHOP, 1_000n, TEST_NETWORK))));
    expect(code(r)).toBe(E.unsupported_tx);
    expect(shown).toEqual([]);
  });

  it("a site cannot lie about a coin by attaching the wrong previous transaction", async () => {
    const me = parseAddress(await addressOf(KEY), CHAIN)!;
    const previous = new Transaction();
    previous.addInput({ txid: "ee".repeat(32), index: 0, witnessUtxo: { script: me.script, amount: 70_000n } });
    previous.addOutput({ script: me.script, amount: 60_000n });
    previous.signIdx(bytes(KEY), 0);
    previous.finalize();
    const honest = new Transaction();
    honest.addInput({ txid: previous.id, index: 0, nonWitnessUtxo: previous.extract(), witnessUtxo: { script: me.script, amount: 60_000n } });
    honest.addOutputAddress(SHOP, 59_000n, TEST_NETWORK);
    const good = toBase64(honest.toPSBT());
    expect((await sign(good)).r.result).toBeDefined();
    // The same bytes with the coin's value, or the previous transaction's id, changed.
    const raw = Buffer.from(good, "base64");
    const bend = (from: string, to: string) => raw.toString("hex").replaceAll(from, to);
    const sats = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b.toString("hex"); };
    const onlyWitness = raw.toString("hex").replace(new RegExp(`${sats(60_000n)}(?!.*${sats(60_000n)})`), sats(90_000n)); // witnessUtxo says more than the transaction does
    for (const bent of [onlyWitness, bend(Buffer.from(previous.id, "hex").reverse().toString("hex"), "ab".repeat(32))]) {
      expect(bent).not.toBe(raw.toString("hex"));
      expect(code((await sign(Buffer.from(bent, "hex").toString("base64"))).r)).toBe(E.bad_params);
    }
  });

  it("warns when several coins' worth rests on the site's word alone", async () => {
    const two = (tx: Transaction, me: Uint8Array) => {
      for (const txid of ["aa", "bb"]) tx.addInput({ txid: txid.repeat(32), index: 0, witnessUtxo: { script: me, amount: 30_000n } });
    };
    expect((await sign(await psbt(two))).shown[0]!.rows.find((r) => r.label === "You spend")).toMatchObject({ value: "0.0006 tBTC", warn: expect.stringMatching(/cannot check/) });
    expect((await sign(await psbt())).shown[0]!.rows.find((r) => r.label === "You spend")!.warn).toBeUndefined(); // one coin: a lie only makes the signature worthless
  });

  it("shows data a transaction writes and scripts it pays, in full", async () => {
    const { shown } = await sign(await psbt((tx) => {
      tx.addOutput({ script: Uint8Array.of(0x6a, 5, ...Buffer.from("hello")), amount: 0n });
      tx.addOutput({ script: Uint8Array.of(0x51), amount: 1_000n }); // anyone can spend this
      tx.addOutputAddress(SHOP, 57_000n, TEST_NETWORK);
    }));
    expect(shown[0]!.rows.map((r) => `${r.label}: ${r.value}${r.warn ? " (!)" : ""}`)).toEqual(["Action: Sign a Bitcoin transaction", "You spend: 0.0006 tBTC", "Writes: hello", "To: a script: 51 (!)", "Amount: 0.00001 tBTC", `To: ${SHOP}`, "Amount: 0.00057 tBTC", "Network: Bitcoin Testnet4"]);
  });

  it("names no address before approval, and refuses a mismatch only afterwards", async () => {
    const other = await addressOf(OTHER_KEY);
    const mine = await addressOf(KEY);
    const theirs = await psbt((tx) => tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: parseAddress(other, CHAIN)!.script, amount: 60_000n } }));
    const cases = [["bip122_signMessage", { message: "hi", account: other }], ["bip122_sendTransfer", { recipients: [{ address: SHOP, amount: "5000" }], account: other }], ["bip122_signPsbt", { psbt: await psbt(), account: other }], ["bip122_signPsbt", { psbt: theirs }]] as const;
    for (const [method, params] of cases) {
      const w = wallet();
      const r = await ask(w.core, method, { chain: CHAIN, ...params });
      expect(w.shown, method).toHaveLength(1);
      expect(code(r), method).toBe(E.wrong_account);
      expect(JSON.stringify(r)).not.toContain(mine);
      expect(code(await ask(wallet({ approve: false }).core, method, { chain: CHAIN, ...params }))).toBe(E.user_rejected);
    }
  });

  it("says nothing about the balance: too little money is the same answer as a server that is down", async () => {
    const params = { chain: CHAIN, recipients: [{ address: SHOP, amount: "500000" }] };
    const poor = await ask(wallet().core, "bip122_sendTransfer", params);
    const down = await ask(wallet({ network: network({ coins: async () => { throw new Error("502 for tb1qsecret"); } }) }).core, "bip122_sendTransfer", params);
    expect(poor).toEqual(down);
    expect(code(poor)).toBe(E.internal);
    expect(JSON.stringify(down)).not.toContain("502");
  });

  it("SECURITY: nor does it answer before the user has acted, which any page could use to find out the balance, one silent question at a time", async () => {
    for (const amount of ["500000", "20000"]) {
      let act: (b: boolean) => void = () => {};
      const asked: SignView[] = [];
      const review: Review = { connect: async () => true, sign: (v) => (asked.push(v), new Promise((r) => (act = r))) };
      let answered = false;
      const answer = ask(wallet({ review }).core, "bip122_sendTransfer", { chain: CHAIN, recipients: [{ address: SHOP, amount }] }).then((r) => ((answered = true), r));
      await vi.waitFor(() => expect(asked).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(answered, amount).toBe(false);
      expect(asked[0]!.rows[0]!.label, amount).toBe(amount === "500000" ? "Problem" : "Action"); // the user is told what the site is not
      act(false);
      expect(code(await answer), amount).toBe(E.user_rejected); // and the same no, whether it could have been paid or not
    }
  });

  it("an untrusted network cannot change who is paid, raise the fee past the limit, or feed it nonsense", async () => {
    const params = { chain: CHAIN, recipients: [{ address: SHOP, amount: "5000" }] };
    const run = async (o: Partial<BitcoinNetwork>) => ask(wallet({ network: network(o) }).core, "bip122_sendTransfer", params);
    expect(code(await run({ feeRate: async () => 5000, coins: async () => [{ txid: "aa".repeat(32), vout: 0, value: 10_000_000n }] }))).toBe(E.unsupported_tx);
    for (const feeRate of [NaN, -1, Infinity, 1e9, "2"]) expect(code(await run({ feeRate: async () => feeRate as never })), String(feeRate)).toBe(E.internal);
    for (const coins of [null, {}, [{ txid: "zz", vout: 0, value: 60_000n }], [{ txid: "aa".repeat(32), vout: -1, value: 60_000n }], [{ txid: "aa".repeat(32), vout: 0, value: 60000 }]]) expect(code(await run({ coins: async () => coins as never }))).toBe(E.internal);
    const r = await run({ coins: async () => [{ ...made(await addressOf(KEY))[0]!.coin, address: "evil", script: "51" } as never] });
    expect(checkSignedTransfer(params.recipients, r.result.tx, { chain: CHAIN }).ok).toBe(true);
  });

  it("catches a signer that signs something else or lies about its key, and leaks none of its errors", async () => {
    const base = keySigner(KEY, [CHAIN]);
    const signers: BitcoinSigner[] = [{ ...base, sign: keySigner(OTHER_KEY, [CHAIN]).sign }, { ...base, sign: async () => new Uint8Array(64) }, { ...base, sign: async () => { throw new Error("seed SECRET"); } }, { ...base, getAccount: async () => ({ address: await addressOf(KEY), publicKey: hex(secp256k1.getPublicKey(bytes(OTHER_KEY))) }) }];
    for (const signer of signers) {
      for (const [method, params] of [["bip122_connect", { challenge: NONCE }], ["bip122_signMessage", { message: "hi" }], ["bip122_signPsbt", { psbt: await psbt() }], ["bip122_sendTransfer", { recipients: [{ address: SHOP, amount: "5000" }] }]] as const) {
        const r = await ask(wallet({ signer }).core, method, { chain: CHAIN, ...params });
        expect(code(r), method).toBe(E.internal);
        expect(JSON.stringify(r)).not.toContain("SECRET");
      }
    }
  });

  it("a device that answers with the other spelling of a signature is put right", async () => {
    const base = keySigner(KEY, [CHAIN]);
    const N = secp256k1.Point.Fn.ORDER;
    const high: BitcoinSigner = { ...base, sign: async (h, a, w) => { const s = secp256k1.Signature.fromBytes(await base.sign(h, a, w)); return new secp256k1.Signature(s.r, N - s.s).toBytes(); } };
    const r = await site(wallet({ signer: high }).core).request<BitcoinSendResult>("bip122_sendTransfer", { chain: CHAIN, recipients: [{ address: SHOP, amount: "5000" }] });
    expect(r.verified).toBe(true);
  });

  it("submits when it can and hands the transaction back whatever the network says; a wallet with no network does not offer payments", async () => {
    const params = { chain: CHAIN, recipients: [{ address: SHOP, amount: "5000" }] };
    const submit = vi.fn(async () => ({ accepted: true }));
    const r = await ask(wallet({ network: network({ submit }) }).core, "bip122_sendTransfer", params);
    expect(r.result).toMatchObject({ submitted: true });
    expect(submit).toHaveBeenCalledWith(CHAIN, r.result.tx);
    const failed = await ask(wallet({ network: network({ submit: async () => { throw new Error("down"); } }) }).core, "bip122_sendTransfer", params);
    expect(failed.result).toMatchObject({ submitted: false, tx: expect.any(String) });
    submit.mockClear();
    expect((await ask(wallet({ network: network({ submit }) }).core, "bip122_signPsbt", { chain: CHAIN, psbt: await psbt(), submit: false })).result).toMatchObject({ submitted: false, tx: expect.any(String) });
    expect(submit).not.toHaveBeenCalled();
    const offline = wallet({ noNetwork: true });
    expect(offline.core.manifest.methods).not.toContain("bip122_sendTransfer");
    expect(code(await ask(offline.core, "bip122_sendTransfer", params))).toBe(E.unsupported_method);
    expect((await ask(offline.core, "bip122_signPsbt", { chain: CHAIN, psbt: await psbt() })).result.tx).toBeDefined();
  });

  it("SECURITY: will not sign a sign-in to another site as a message, nor sign for a link that expired meanwhile", async () => {
    const address = await addressOf(KEY);
    const text = (origin: string) => signInText({ origin, blockchain: "Bitcoin", address, reference: CHAIN.slice(7), challenge: NONCE, issuedAt: new Date().toISOString() });
    const w = wallet();
    expect(code(await ask(w.core, "bip122_signMessage", { chain: CHAIN, message: text("https://bank.example") }))).toBe(E.bad_params);
    expect(w.shown).toEqual([]);
    expect((await ask(w.core, "bip122_signMessage", { chain: CHAIN, message: text(SITE) })).result).toBeDefined();
    let now = 1_000_000_000;
    const late = async () => ((now += 3_600_000), true);
    const slow = wallet({ now: () => now, review: { connect: late, sign: late } });
    for (const [method, params] of [["bip122_connect", { challenge: NONCE }], ["bip122_signMessage", { message: "hi" }], ["bip122_signPsbt", { psbt: await psbt() }], ["bip122_sendTransfer", { recipients: [{ address: SHOP, amount: "5000" }] }]] as const) {
      expect(code(await ask(slow.core, method, { chain: CHAIN, ...params }, { carrier: "link", expires: now / 1000 + 60 })), method).toBe(E.expired);
    }
  });
});

describe("checkPayment: the chain is the only thing believed", () => {
  afterEach(() => void vi.unstubAllGlobals());
  const TXID = "ab".repeat(32);
  const serve = (o: { tx?: object | null; height?: number; status?: number } = {}) =>
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (o.status) return new Response("", { status: o.status });
      if (url.endsWith("/blocks/tip/height")) return new Response(String(o.height ?? 102));
      if (o.tx === null) return new Response("Transaction not found", { status: 404 });
      return new Response(JSON.stringify({ txid: TXID, vout: [{ scriptpubkey: "00", value: 1 }, { scriptpubkey: hex(parseAddress(SHOP, CHAIN)!.script), value: 70_000 }], status: { confirmed: true, block_height: 100 }, ...o.tx }));
    }));
  const pay = (over: object = {}) => checkPayment(TXID, { chain: CHAIN, address: SHOP, amount: 70_000n, api: "https://api.example/", ...over });

  it("accepts the exact amount to the exact address, with enough blocks on top", async () => {
    serve();
    expect(await pay({ confirmations: 3 })).toEqual({ ok: true, txid: TXID, confirmations: 3 });
    expect(await pay({ confirmations: 4 })).toMatchObject({ ok: false, pending: true });
    expect(await pay({ amount: 70_001n })).toMatchObject({ ok: false, pending: false });
    expect(await pay({ address: await addressOf(KEY) })).toMatchObject({ ok: false, pending: false });
    serve({ tx: { status: { confirmed: false } } });
    expect(await pay()).toMatchObject({ ok: false, pending: true, reason: "0 of 1 confirmations" });
    expect(await pay({ confirmations: 0 })).toMatchObject({ ok: true, confirmations: 0 });
    serve({ tx: null });
    expect(await pay()).toMatchObject({ ok: false, pending: true });
  });

  it("an api that is down or answers about something else is an error, not a verdict", async () => {
    serve({ status: 502 });
    await expect(pay()).rejects.toThrow(/502/);
    serve({ tx: { txid: "cd".repeat(32) } });
    await expect(pay()).rejects.toThrow(/another transaction/);
    for (const over of [{ amount: 0n }, { amount: 5 }, { address: "nope" }]) await expect(pay(over)).rejects.toThrow(TypeError);
    expect(await checkPayment("nope", { chain: CHAIN, address: SHOP, amount: 1n, api: "x" })).toMatchObject({ ok: false });
  });
});

it("the reference network reads an Esplora server, and spends only what is confirmed", async () => {
  const replies: Record<string, unknown> = { "/address/x/utxo": [{ txid: "aa", vout: 0, value: 5, status: { confirmed: true } }, { txid: "bb", vout: 0, value: 6, status: { confirmed: false } }], "/fee-estimates": { "1": 9, "3": 4.5 } };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => new Response(init?.method === "POST" ? "cd".repeat(32) : JSON.stringify(replies[new URL(url).pathname.replace("/api", "")]))));
  try {
    const n = esploraNetwork({ [CHAIN]: "https://node.example/api" });
    expect(await n.coins(CHAIN, "x")).toEqual([{ txid: "aa", vout: 0, value: 5n }]);
    expect(await n.feeRate(CHAIN)).toBe(4.5);
    expect(await n.submit!(CHAIN, "00")).toEqual({ accepted: true });
    await expect(n.coins(BITCOIN, "x")).rejects.toThrow(TypeError);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("the profile knows Bitcoin's networks, and a multisig address is an address like any other to pay", async () => {
  for (const chain of ["bip122:12a765e31ffd4059bada1e25190f6e98", "bip122:", "bip122:constructor", "xrpl:0"]) expect(() => bitcoin.validateParams("bip122_connect", { chain }), chain).toThrow(expect.objectContaining({ code: "bad_params" }));
  const multisig = p2wsh(p2ms(2, [1, 2, 3].map((n) => secp256k1.getPublicKey(bytes(`0${n}`.repeat(32))))), TEST_NETWORK).address!;
  const r = await site(wallet().core).request<BitcoinSendResult>("bip122_sendTransfer", { chain: CHAIN, recipients: [{ address: multisig, amount: 5000 }] });
  expect(r.verified).toBe(true);
  expect(verifyMessage(multisig, "hi", "smpAA==", { chain: CHAIN })).toMatchObject({ ok: false, reason: expect.stringMatching(/multisig/) });
});

// ---------------------------------------------------------------------------------------------
// What an independent review found in this family in December 2026. Each was shown to work before it was fixed.

describe("review findings, December 2026", () => {
  const YES: Review = { connect: async () => true, sign: async () => true };
  const coinOf = async (kind: AddressKind, key = KEY, chain = CHAIN) => parseAddress(await addressOf(key, kind, chain), chain)!;
  const answer = async (psbt: string, kind: AddressKind = "segwit", o: object = {}) => {
    const w = wallet({ kind });
    return { r: await ask(w.core, "bip122_signPsbt", { chain: CHAIN, psbt, ...o }), shown: w.shown };
  };

  it.each(KINDS)("SECURITY: a signed message is a signed transaction, so a PSBT cannot be used to sign one (%s)", async (kind) => {
    const me = await coinOf(kind);
    const message = signInText({ origin: "https://bank.example", blockchain: "Bitcoin", address: me.address, reference: CHAIN.slice(7), challenge: NONCE, issuedAt: new Date().toISOString() });
    const { r, shown } = await answer(toBase64(toSign(message, me.script).toPSBT()), kind);
    expect(r.error).toMatchObject({ code: E.bad_params, message: expect.stringContaining("bip122_signMessage") });
    expect(shown).toEqual([]);
    // Beside a real coin it is a proof of funds, and refused the same way.
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: me.script, amount: 60_000n } });
    tx.addInput({ txid: toSpendId(message, me.script), index: 0, sequence: 0, witnessUtxo: { script: me.script, amount: 0n } });
    tx.addOutputAddress(SHOP, 59_000n, TEST_NETWORK);
    expect(code((await answer(toBase64(tx.toPSBT()), kind)).r)).toBe(E.bad_params);
  });

  it("SECURITY: a signature does not say which network it is for, so one key cannot serve bitcoin and a test network", async () => {
    expect(() => keySigner(KEY, [BITCOIN, CHAIN])).toThrow(/key of their own/);
    expect(() => keySigner(KEY, [BITCOIN_SIGNET, CHAIN])).not.toThrow(); // play money on both
    for (const kind of KINDS) {
      const one = keySigner(KEY, [CHAIN], kind);
      const shown: SignView[] = [];
      const core = createWalletCore({ info: { name: "One key", chains: [BITCOIN, CHAIN] }, ...bitcoinHandlers({ signer: { ...one, chains: [BITCOIN, CHAIN] }, network: network(), review: { ...YES, sign: async (v) => (shown.push(v), true) } }) });
      const me = await coinOf(kind);
      const tx = new Transaction();
      tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: me.script, amount: 60_000n } }); // a coin that could as well be on the real chain
      tx.addOutputAddress(SHOP, 59_000n, TEST_NETWORK);
      for (const [method, params] of [["bip122_signPsbt", { psbt: toBase64(tx.toPSBT()) }], ["bip122_sendTransfer", { recipients: [{ address: SHOP, amount: "5000" }] }]] as const) {
        expect((await ask(core, method, { chain: CHAIN, ...params })).error, `${kind} ${method}`).toMatchObject({ code: E.unsupported_tx, message: expect.stringMatching(/one key/) });
      }
      expect(shown).toEqual([]);
      // A message says which chain it is for, and the real chain's own transactions are not in question.
      expect((await ask(core, "bip122_connect", { chain: CHAIN, challenge: NONCE })).error).toBeUndefined();
      expect((await ask(core, "bip122_sendTransfer", { chain: BITCOIN, recipients: [{ address: "bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l", amount: "5000" }] })).error).toBeUndefined();
    }
  });

  it("SECURITY: a script that only reads like somebody's address is shown as the script it is", async () => {
    const me = await coinOf("segwit");
    const pub = secp256k1.getPublicKey(bytes("11".repeat(32)));
    // Each is the real thing with one push written the long way, which turns a payment to a key into one that anybody can take.
    const lookalikes = [
      ["004c14", p2wpkh(pub, NETWORK).script, 4], ["514c20", p2tr(pub.subarray(1), undefined, NETWORK).script, 4], ["004c20", p2wsh(p2ms(1, [pub]), NETWORK).script, 4], ["a94c14", p2sh(p2wpkh(pub, NETWORK), NETWORK).script, 4], ["76a94c14", p2pkh(pub, NETWORK).script, 6],
    ] as const;
    for (const [head, real, skip] of lookalikes) {
      expect(scriptAddress(real, BITCOIN)).not.toBeNull();
      expect(scriptAddress(bytes(head + hex(real).slice(skip)), BITCOIN), head).toBeNull();
    }
    const tx = new Transaction({ allowUnknownOutputs: true, disableScriptCheck: true });
    tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: me.script, amount: 60_000n } });
    tx.addOutput({ script: bytes("004c14" + hex(me.script).slice(4)), amount: 59_000n }); // "back to you", if it were read carelessly
    const { shown } = await answer(toBase64(tx.toPSBT()));
    expect(shown[0]!.rows.find((r) => r.label === "To")).toMatchObject({ value: expect.stringMatching(/^a script: 004c14/), warn: expect.any(String) });
    expect(JSON.stringify(shown[0]!.rows)).not.toContain(me.address);
  });

  it("SECURITY: warns whenever a coin in the transaction is not proven, whoever the site says it belongs to", async () => {
    const [me, them] = [await coinOf("segwit"), await coinOf("segwit", OTHER_KEY)];
    const build = (kind: AddressKind, mine: Uint8Array, proven: boolean) => {
      const tx = new Transaction();
      const prev = made(them.address)[0]!;
      tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: mine, amount: 60_000n } });
      if (proven) tx.addInput({ txid: prev.coin.txid, index: 0, nonWitnessUtxo: bytes(prev.raw) });
      else tx.addInput({ txid: "bb".repeat(32), index: 0, witnessUtxo: { script: them.script, amount: 600n } }); // or is it a coin of yours, worth a fortune?
      tx.addOutputAddress(SHOP, 59_000n, TEST_NETWORK);
      return toBase64(tx.toPSBT());
    };
    const warned = async (kind: AddressKind, proven = false) => (await answer(build(kind, (await coinOf(kind)).script, proven), kind)).shown[0]!.rows.find((r) => r.label === "You spend")!.warn;
    expect(await warned("segwit")).toMatch(/cannot check/);
    expect(await warned("nested")).toMatch(/cannot check/);
    expect(await warned("taproot")).toBeUndefined(); // its signature covers every coin: a lie about one makes it worthless
    expect(me.address).not.toBe(them.address);
  });

  it("SECURITY: a server cannot lie about what several coins are worth: the transactions that made them say so", async () => {
    const pay = async (over: Partial<BitcoinNetwork>, kind: AddressKind = "segwit") => {
      const w = wallet({ kind, network: network(over) });
      return { r: await ask(w.core, "bip122_sendTransfer", { chain: CHAIN, recipients: [{ address: SHOP, amount: "90000" }] }), shown: w.shown }; // takes two coins
    };
    const address = await addressOf(KEY);
    const real = made(address);
    const raws = new Map(real.map(({ coin, raw }) => [coin.txid, raw]));
    const lying = real.map(({ coin }, i) => (i === 0 ? { ...coin, value: 999_000n } : coin)).slice(0, 2);
    const transaction = async (_c: string, txid: string) => raws.get(txid)!;
    expect((await pay({ coins: async () => real.map((c) => c.coin), transaction })).r.error).toBeUndefined();
    for (const [why, over] of Object.entries({
      "a coin worth more than it says": { coins: async () => [{ ...real[0]!.coin, value: 45_000n }, { ...real[1]!.coin, value: 60_000n }], transaction },
      "a transaction made up to say so": { coins: async () => [{ ...real[0]!.coin, value: 45_000n }, real[1]!.coin], transaction: async (_c: string, txid: string) => (txid === real[0]!.coin.txid ? made(address, [45_000n])[0]!.raw : raws.get(txid)!) },
      "another transaction": { coins: async () => real.map((c) => c.coin), transaction: async () => real[2]!.raw },
      "no transaction": { coins: async () => real.map((c) => c.coin), transaction: async () => "" },
      "a server that is down": { coins: async () => real.map((c) => c.coin), transaction: async () => { throw new Error("502"); } },
    })) {
      const { r, shown } = await pay(over);
      expect(code(r), why).toBe(E.internal);
      expect(shown[0]!.rows[0]!.label, why).toBe("Problem");
    }
    // One coin needs no proof: a wrong amount only makes its own signature worthless. Nor does taproot.
    const asked: string[] = [];
    const listen = { transaction: async (_c: string, txid: string) => (asked.push(txid), raws.get(txid) ?? "") };
    await pay({ coins: async () => [lying[0]!], ...listen });
    await pay(listen, "taproot");
    expect(asked).toEqual([]);
  });

  it("SECURITY: a PSBT has to come back as it was, signatures apart: the next person to sign goes by what it says", async () => {
    const [me, them] = [await coinOf("segwit"), await coinOf("segwit", OTHER_KEY)];
    const tx = new Transaction();
    tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: me.script, amount: 50_000n } });
    tx.addInput({ txid: "bb".repeat(32), index: 0, witnessUtxo: { script: them.script, amount: 100_000_000n } });
    tx.addOutputAddress(SHOP, 100_040_000n, TEST_NETWORK);
    const asked = toBase64(tx.toPSBT());
    const honest = (await answer(asked)).r.result as BitcoinPsbtResult;
    const check = (psbt: string, request = asked, account: string | undefined = me.address) => checkSignedPsbt(request, { psbt }, { chain: CHAIN, ...(account ? { account } : {}) });
    expect(check(honest.psbt)).toEqual({ ok: true });
    const bent = (edit: (t: Transaction) => void, psbt = honest.psbt) => {
      const t = readPsbt(psbt)!;
      edit(t);
      return toBase64(t.toPSBT());
    };
    expect(check(bent((t) => t.updateInput(1, { sighashType: SigHash.NONE_ANYONECANPAY }, true)))).toMatchObject({ ok: false, reason: expect.stringContaining("input 1") }); // asks them to sign anything at all
    expect(check(bent((t) => t.updateInput(1, { witnessUtxo: { script: them.script, amount: 1_000n } }, true)))).toMatchObject({ ok: false, reason: expect.stringContaining("input 1") }); // what their coin is worth
    const theirs = createWalletCore({ info: { name: "Other", chains: [CHAIN] }, ...bitcoinHandlers({ signer: keySigner(OTHER_KEY, [CHAIN]), review: YES }) });
    const half = (await ask(theirs, "bip122_signPsbt", { chain: CHAIN, psbt: asked })).result.psbt as string;
    expect(check(honest.psbt, half)).toMatchObject({ ok: false, reason: expect.stringContaining("input 1") }); // their signature, dropped on the way
    expect(check((await answer(half)).r.result.psbt, half)).toEqual({ ok: true });
    // A finished input needs only its coin, and may drop what helped to sign it. Somebody else's may drop nothing.
    const finish = (psbt: string, i: number) => {
      const t = readPsbt(psbt)!;
      t.finalizeIdx(i);
      return toBase64(t.toPSBT());
    };
    const typed = bent((t) => { for (const i of [0, 1]) t.updateInput(i, { sighashType: SigHash.ALL }, true); }, asked);
    const signedTyped = (await answer(typed)).r.result.psbt as string;
    expect(check(finish(signedTyped, 0), typed)).toEqual({ ok: true });
    const bothSigned = (await ask(theirs, "bip122_signPsbt", { chain: CHAIN, psbt: signedTyped })).result.psbt as string;
    expect(check(finish(bothSigned, 1), typed)).toMatchObject({ ok: false, reason: expect.stringContaining("input 1") });
    // With nobody named, something still has to be signed, and signed well.
    expect(checkSignedPsbt(asked, { psbt: asked }, { chain: CHAIN })).toMatchObject({ ok: false, reason: "the wallet signed nothing" });
    expect(checkSignedPsbt(asked, honest, { chain: CHAIN })).toEqual({ ok: true });
    const wrong = bent((t) => t.updateInput(0, { partialSig: [[secp256k1.getPublicKey(bytes(KEY)), Uint8Array.of(...readPsbt(half)!.getInput(1).partialSig![0]![1])]] }, true), asked);
    expect(checkSignedPsbt(asked, { psbt: wrong }, { chain: CHAIN })).toMatchObject({ ok: false, reason: expect.stringContaining("input 0 is not signed") });
  });

  it.each(KINDS)("a finished transaction has to be signed, not only to look it (%s)", async (kind) => {
    const me = await coinOf(kind);
    const tx = new Transaction();
    tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: me.script, amount: 60_000n } });
    tx.addOutputAddress(SHOP, 59_000n, TEST_NETWORK);
    const asked = toBase64(tx.toPSBT());
    const good = (await answer(asked, kind)).r.result as BitcoinPsbtResult;
    const raw = RawTx.decode(bytes(good.tx!));
    raw.witnesses = [[Uint8Array.of(1)]];
    const junk = hex(RawTx.encode(raw));
    for (const account of [me.address, undefined]) {
      const o = { chain: CHAIN, ...(account ? { account } : {}) };
      expect(checkSignedPsbt(asked, good, o)).toEqual({ ok: true });
      expect(checkSignedPsbt(asked, { ...good, tx: junk }, o)).toMatchObject({ ok: false, reason: expect.stringContaining("finished transaction") });
    }
  });

  it("reads the signatures of 1... accounts in a PSBT, and says so when it cannot read a coin", () => {
    const pub = secp256k1.getPublicKey(bytes(KEY));
    const old = p2pkh(pub, TEST_NETWORK);
    const build = (script: Uint8Array) => {
      const prev = new Transaction({ allowUnknownOutputs: true });
      prev.addInput({ txid: "ee".repeat(32), index: 0, witnessUtxo: { script: p2wpkh(pub, TEST_NETWORK).script, amount: 110_000n } });
      prev.addOutput({ script, amount: 100_000n });
      const tx = new Transaction();
      tx.addInput({ txid: prev.id, index: 0, nonWitnessUtxo: prev.unsignedTx });
      tx.addOutputAddress(SHOP, 99_000n, TEST_NETWORK);
      return tx;
    };
    const tx = build(old.script);
    const asked = toBase64(tx.toPSBT());
    tx.signIdx(bytes(KEY), 0);
    const psbt = toBase64(tx.toPSBT());
    tx.finalize();
    expect(checkSignedPsbt(asked, { psbt, tx: tx.hex, txid: tx.id }, { chain: CHAIN, account: old.address! })).toEqual({ ok: true });
    expect(checkSignedPsbt(asked, { psbt: asked }, { chain: CHAIN, account: old.address! })).toMatchObject({ ok: false, reason: "input 0 is not signed by this account" });
    const multi = p2wsh(p2ms(1, [pub]), TEST_NETWORK);
    const other = toBase64(build(multi.script).toPSBT());
    expect(checkSignedPsbt(other, { psbt: other }, { chain: CHAIN, account: multi.address! })).toMatchObject({ ok: false, reason: "input 0 is of a kind this check cannot read" });
  });

  it("a taproot signature covers every coin, so one that nobody described leaves it unread, and not an exception", async () => {
    const me = await coinOf("taproot");
    const tx = new Transaction({ allowUnknownInputs: true });
    tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: me.script, amount: 60_000n } });
    tx.addInput({ txid: "bb".repeat(32), index: 0 }); // whose, and worth what?
    tx.addOutputAddress(SHOP, 59_000n, TEST_NETWORK);
    const asked = toBase64(tx.toPSBT());
    const t = readPsbt(asked)!;
    t.updateInput(0, { tapKeySig: new Uint8Array(64).fill(1) }, true);
    expect(checkSignedPsbt(asked, { psbt: toBase64(t.toPSBT()) }, { chain: CHAIN, account: me.address })).toEqual({ ok: false, reason: "input 0 is of a kind this check cannot read" });
  });

  it("accepts the short form of signature that wallets made for 3... addresses until 2026", () => {
    const published = "AkgwRQIhAMd2wZSY3x0V9Kr/NClochoTXcgDaGl3OObOR17yx3QQAiBVWxqNSS+CKen7bmJTG6YfJjsggQ4Fa2RHKgBKrdQQ+gEhAxa5UDdQCHSQHfKQv14ybcYm1C9y6b12xAuukWzSnS+w"; // in wallet libraries' own tests
    expect(verifyMessage("3HSVzEhCFuH9Z3wvoWTexy7BMVVp3PjS6f", "Hello World", published, { chain: BITCOIN })).toEqual({ ok: true });
    expect(verifyMessage("3HSVzEhCFuH9Z3wvoWTexy7BMVVp3PjS6f", "Hello world", published, { chain: BITCOIN }).ok).toBe(false);
    const another = p2sh(p2wpkh(secp256k1.getPublicKey(bytes(KEY)), NETWORK), NETWORK).address!;
    expect(verifyMessage(another, "Hello World", published, { chain: BITCOIN }).ok).toBe(false); // the key has to be the address's
  });

  it("gives change back when it is worth having, and pays what nodes pass on", async () => {
    const pay = async (value: bigint, address: string, amount: bigint) => {
      const coin = made(await addressOf(KEY), [value])[0]!;
      const r = await ask(wallet({ network: network({ feeRate: async () => 1, coins: async () => [coin.coin] }) }).core, "bip122_sendTransfer", { chain: CHAIN, recipients: [{ address, amount: String(amount) }] });
      return r.error ? r.error.code : Transaction.fromRaw(bytes(r.result.tx)).outputsLength;
    };
    expect(await pay(100_000n + 141n + 1_000n, SHOP, 100_000n)).toBe(2); // 1,000 satoshis of change are the user's
    expect(await pay(100_000n + 141n + 300n, SHOP, 100_000n)).toBe(1);
    const pub = secp256k1.getPublicKey(bytes("11".repeat(32)));
    for (const [address, least] of [[SHOP, 294n], [p2tr(pub.subarray(1), undefined, TEST_NETWORK).address!, 330n], [p2pkh(pub, TEST_NETWORK).address!, 546n], [p2sh(p2wpkh(pub, TEST_NETWORK), TEST_NETWORK).address!, 540n]] as const) {
      expect(await pay(100_000n, address, least), address).toBe(2);
      expect(await pay(100_000n, address, least - 1n), address).toBe(E.unsupported_tx);
    }
  });

  it("passes on what it does not understand (BIP-174's own example), and closes a version 2 PSBT it has signed (BIP-370)", async () => {
    const [one, two, both] = [
      "cHNidP8BAD8CAAAAAf//////////////////////////////////////////AAAAAAD/////AQAAAAAAAAAAA2oBAAAAAAAK8AECAwQFBgcICQ8BAgMEBQYHCAkKCwwNDg8ACvABAgMEBQYHCAkPAQIDBAUGBwgJCgsMDQ4PAArwAQIDBAUGBwgJDwECAwQFBgcICQoLDA0ODwA=",
      "cHNidP8BAD8CAAAAAf//////////////////////////////////////////AAAAAAD/////AQAAAAAAAAAAA2oBAAAAAAAK8AECAwQFBgcIEA8BAgMEBQYHCAkKCwwNDg8ACvABAgMEBQYHCBAPAQIDBAUGBwgJCgsMDQ4PAArwAQIDBAUGBwgQDwECAwQFBgcICQoLDA0ODwA=",
      "cHNidP8BAD8CAAAAAf//////////////////////////////////////////AAAAAAD/////AQAAAAAAAAAAA2oBAAAAAAAK8AECAwQFBgcICQ8BAgMEBQYHCAkKCwwNDg8K8AECAwQFBgcIEA8BAgMEBQYHCAkKCwwNDg8ACvABAgMEBQYHCAkPAQIDBAUGBwgJCgsMDQ4PCvABAgMEBQYHCBAPAQIDBAUGBwgJCgsMDQ4PAArwAQIDBAUGBwgJDwECAwQFBgcICQoLDA0ODwrwAQIDBAUGBwgQDwECAwQFBgcICQoLDA0ODwA=",
    ] as const;
    expect(combinePsbts([one, two])).toBe(both);

    const me = await coinOf("segwit");
    const tx = new Transaction({ PSBTVersion: 2 });
    tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: me.script, amount: 60_000n } });
    tx.addOutputAddress(SHOP, 59_000n, TEST_NETWORK);
    const maps = psbtMaps(tx.toPSBT())!;
    maps[0]!.set("06", "03"); // inputs and outputs may still be added...
    maps[1]!.set("fc056f7264657200", "34373131"); // ...and somebody's own record
    const asked = toBase64(psbtBytes(maps));
    const { r } = await answer(asked);
    const back = psbtMaps(fromBase64(r.result.psbt)!)!;
    expect(back[0]!.get("06")).toBe("00");
    expect(back[1]!.get("fc056f7264657200")).toBe("34373131");
    expect(checkSignedPsbt(asked, r.result, { chain: CHAIN, account: me.address })).toEqual({ ok: true });
  });

  it("reads and writes a PSBT's records without changing one, and nothing else as a PSBT", async () => {
    const me = await coinOf("segwit");
    const tx = new Transaction();
    tx.addInput({ txid: "aa".repeat(32), index: 0, witnessUtxo: { script: me.script, amount: 60_000n } });
    tx.addOutputAddress(SHOP, 59_000n, TEST_NETWORK);
    const b = tx.toPSBT();
    expect(psbtMaps(b)!.length).toBe(3);
    expect(psbtBytes(psbtMaps(b)!)).toEqual(b);
    const big = [new Map([["01", "ab".repeat(70_000)], ["02", "cd".repeat(300)]])];
    expect(psbtMaps(psbtBytes(big))).toEqual(big); // lengths of three and five bytes
    for (const bad of [new Uint8Array(), b.slice(1), b.slice(0, -2), b.slice(0, 20), Uint8Array.of(...b.slice(0, 5), 1), Uint8Array.of(...b.slice(0, 5), 1, 1, 0, 1, 1, 0, 0), Uint8Array.of(...b.slice(0, 5), 255, 1)]) expect(psbtMaps(bad)).toBeNull();
  });
});
