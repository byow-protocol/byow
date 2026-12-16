// What a server asks the XRP Ledger and Stellar: who may sign for an account, and has this hash paid this invoice? The servers here answer from
// memory, the way the real ones did on 2026-12-16 (experiments/chains runs the same code against those).
import { Wallet, encode } from "xrpl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPayment } from "../src/stellar/profile.js";
import { seedSigner } from "../src/stellar/signer.js";
import { checkPayment as checkStellar, checkSignedPayment as checkStellarSigned, horizon } from "../src/stellar/verify.js";
import { stellarHandlers } from "../src/stellar/wallet.js";
import { createWalletCore } from "../src/wallet/index.js";
import { PUBLIC_LEDGERS, checkPayment, checkSignedPayment, ledger, verifySignIn, xrplVerified } from "../src/xrpl/verify.js";
import { signInTransaction } from "../src/xrpl/profile.js";
import fixtures from "./fixtures/stellar.json" with { type: "json" };
import { ask } from "./support/evm.js";

afterEach(() => void vi.unstubAllGlobals());
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("the XRP Ledger", () => {
  const me = Wallet.fromSeed("sEdTM1uX8pu2do5XvTnutH6HsouMaM2"); // published: holds nothing
  const shop = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";
  const CHAIN = "xrpl:1";
  const { tx_blob, hash } = me.sign({ TransactionType: "Payment", Account: me.classicAddress, Destination: shop, Amount: "2500000", DestinationTag: 42, Fee: "12", Sequence: 7, LastLedgerSequence: 5000 });
  const invoice = { chain: CHAIN, account: me.classicAddress, destination: shop, amount: "2500000", destinationTag: 42 };
  const meta = (result: string) => encode({ TransactionResult: result, TransactionIndex: 0, AffectedNodes: [] } as never);
  /** A server that answers these methods, and keeps what it was asked. */
  const serve = (answers: Record<string, object>) => {
    const asked: { url: string; method: string; params: any }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      const { method, params } = JSON.parse(init.body);
      asked.push({ url, method, params: params[0] });
      return json({ result: answers[method] ?? { error: "unknownCmd" } });
    });
    return asked;
  };

  it("says paid only for a validated success of exactly the invoice", async () => {
    const asked = serve({ tx: { tx: tx_blob, meta: meta("tesSUCCESS"), validated: true, ledger_index: 4950, hash } });
    expect(await checkPayment(hash, invoice)).toEqual({ ok: true, hash, ledgerIndex: 4950 });
    expect(await checkPayment(hash.toLowerCase(), invoice)).toMatchObject({ ok: true });
    expect(asked[0]).toEqual({ url: PUBLIC_LEDGERS[CHAIN], method: "tx", params: { transaction: hash, binary: true } });
    for (const other of [{ amount: "2500001" }, { destinationTag: 43 }, { destination: me.classicAddress }, { account: shop }, { amount: { currency: "USD", issuer: shop, value: "1" } }]) expect(await checkPayment(hash, { ...invoice, ...other })).toMatchObject({ ok: false, pending: false });
    serve({ tx: { tx_blob, meta_blob: meta("tesSUCCESS"), validated: true, ledger_index: 4950, hash } }); // the newer version of the API
    expect(await checkPayment(hash, { ...invoice, rpc: "https://my.server/" })).toMatchObject({ ok: true });
  });

  it("tells not yet from never", async () => {
    serve({ tx: { error: "txnNotFound" } });
    expect(await checkPayment(hash, invoice)).toMatchObject({ ok: false, pending: true });
    serve({ tx: { tx: tx_blob, meta: "", validated: false } });
    expect(await checkPayment(hash, invoice)).toMatchObject({ ok: false, pending: true });
    serve({ tx: { tx: tx_blob, meta: meta("tecUNFUNDED_PAYMENT"), validated: true, ledger_index: 4950 } });
    expect(await checkPayment(hash, invoice)).toEqual({ ok: false, reason: "the transaction failed (tecUNFUNDED_PAYMENT)", pending: false });
    const lastLedgerSequence = (checkSignedPayment(tx_blob, invoice) as { lastLedgerSequence: number }).lastLedgerSequence;
    for (const [index, pending] of [[5000, true], [5001, false]] as const) {
      serve({ ledger: { ledger_index: index }, tx: { error: "txnNotFound" } });
      expect(await checkPayment(hash, { ...invoice, lastLedgerSequence }), String(index)).toMatchObject({ ok: false, pending });
    }
    expect(await checkPayment("nope", invoice)).toMatchObject({ ok: false, pending: false });
  });

  it("a server that is down, confused or asked about the wrong chain is an error, never an answer", async () => {
    vi.stubGlobal("fetch", async () => new Response("<h1>502</h1>", { status: 502 }));
    await expect(checkPayment(hash, invoice)).rejects.toThrow(/did not answer \(502\)/);
    serve({ tx: { error: "noNetwork", error_message: "Not synced to the network." } });
    await expect(checkPayment(hash, invoice)).rejects.toThrow(/Not synced/);
    const other = me.sign({ TransactionType: "Payment", Account: me.classicAddress, Destination: shop, Amount: "2500000", DestinationTag: 42, Fee: "13", Sequence: 8, LastLedgerSequence: 5000 });
    serve({ tx: { tx: other.tx_blob, meta: meta("tesSUCCESS"), validated: true, ledger_index: 4950 } });
    await expect(checkPayment(hash, invoice)).rejects.toThrow(/another transaction/);
    await expect(ledger({ "xrpl:0": "https://x/" }).submit(tx_blob, CHAIN)).rejects.toThrow(/no server for xrpl:1/);
  });

  it("reads who may sign for an account from a validated ledger, and takes nothing else for 'there is no such account'", async () => {
    const root = { Account: me.classicAddress, Flags: 0, Sequence: 7 };
    serve({ account_info: { account_data: root, validated: true } });
    expect(await ledger().accountRoot(me.classicAddress, CHAIN)).toEqual(root);
    serve({ account_info: { error: "actNotFound", validated: true } });
    expect(await ledger().accountRoot(me.classicAddress, CHAIN)).toBeNull();
    for (const bad of [{ error: "actNotFound" }, { error: "noCurrent" }, { account_data: root }, { account_data: { ...root, Account: shop }, validated: true }]) {
      serve({ account_info: bad });
      await expect(ledger().accountRoot(me.classicAddress, CHAIN), JSON.stringify(bad)).rejects.toThrow();
    }
    // And through the checking profile: a disabled master key is only found this way.
    const challenge = "nonce0123456789abcdef";
    const proof = me.sign(signInTransaction({ address: me.classicAddress, publicKey: me.publicKey }, { origin: "https://site.example", chain: CHAIN, challenge, iat: Math.floor(Date.now() / 1000) }) as never).tx_blob;
    const parse = async () => xrplVerified({ origin: "https://site.example", accountRoot: ledger().accountRoot }).parseResult("xrpl_connect", { address: me.classicAddress, publicKey: me.publicKey, proof }, { chain: CHAIN, challenge });
    expect(verifySignIn(proof, { origin: "https://site.example", chain: CHAIN, challenge }).ok).toBe(true);
    serve({ account_info: { account_data: root, validated: true } });
    await expect(parse()).resolves.toMatchObject({ address: me.classicAddress });
    serve({ account_info: { account_data: { ...root, Flags: 0x00100000 }, validated: true } });
    await expect(parse()).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("submits, and says what the server said", async () => {
    for (const [answer, accepted] of [[{ engine_result: "tesSUCCESS", accepted: true }, true], [{ engine_result: "terQUEUED" }, true], [{ engine_result: "temREDUNDANT" }, false], [{ engine_result: "tefALREADY" }, true], [{ engine_result: "tecPATH_DRY", applied: true }, true]] as const) {
      const asked = serve({ submit: answer });
      expect(await ledger().submit(tx_blob, CHAIN)).toEqual({ accepted, engineResult: answer.engine_result });
      expect(asked[0]!.params).toEqual({ tx_blob });
    }
  });
});

describe("Stellar", () => {
  const { me, other } = fixtures.keys;
  const CHAIN = "stellar:testnet";
  const invoice = { chain: CHAIN, account: me.address, destination: other.address, amount: "12.5", memo: "invoice 42" };
  const signed = async () => {
    const core = createWalletCore({ info: { name: "S", chains: [CHAIN] }, ...stellarHandlers({ signer: seedSigner(me.seed), review: { connect: async () => true, sign: async () => true } }) });
    return (await ask(core, "stellar_signTransaction", { chain: CHAIN, xdr: buildPayment({ source: me.address, sequence: "1", destination: other.address, amount: "12.5", memo: "invoice 42" }) })).result as { xdr: string; hash: string };
  };
  const serve = (answer: (url: string) => Response) => vi.stubGlobal("fetch", async (url: string) => answer(url));

  it("says paid only for a success of exactly the invoice, and tells not yet from never", async () => {
    const { xdr, hash } = await signed();
    const { maxTime } = checkStellarSigned(xdr, invoice) as { maxTime: number };
    const found = (over: object = {}) => serve(() => json({ hash, ledger: 77, successful: true, envelope_xdr: xdr, ...over }));
    found();
    expect(await checkStellar(hash, invoice)).toEqual({ ok: true, hash, ledger: 77 });
    vi.useFakeTimers({ now: Date.now() + 86_400_000, toFake: ["Date"] });
    expect(await checkStellar(hash, { ...invoice, maxTime })).toMatchObject({ ok: true }); // long after its time limit it is still paid
    vi.useRealTimers();
    for (const over of [{ amount: "12.4" }, { memo: "invoice 43" }, { destination: me.address }, { account: other.address }]) expect(await checkStellar(hash, { ...invoice, ...over })).toMatchObject({ ok: false, pending: false });
    found({ successful: false });
    expect(await checkStellar(hash, invoice)).toMatchObject({ ok: false, reason: "the transaction failed", pending: false });
    await expect(checkStellar("00".repeat(32), { ...invoice })).resolves.toMatchObject({ ok: false });
    found();
    await expect(checkStellar("00".repeat(32), invoice)).rejects.toThrow(/another transaction/);

    serve(() => json({ status: 404 }, 404));
    expect(await checkStellar(hash, { ...invoice, maxTime })).toMatchObject({ ok: false, pending: true });
    expect(await checkStellar(hash, { ...invoice, maxTime: 1 })).toEqual({ ok: false, reason: "its time limit has passed, and it was never paid", pending: false });
    serve(() => json({}, 503));
    await expect(checkStellar(hash, invoice)).rejects.toThrow(/503/);
  });

  it("asks the server it is given, or the public one for the chain", async () => {
    const urls: string[] = [];
    serve((url) => (urls.push(url), json({}, 404)));
    await horizon().account(me.address, CHAIN);
    await horizon("https://my.horizon/").account(me.address, "stellar:pubnet");
    await horizon({ "stellar:pubnet": "https://h.example" }).transaction("ab".repeat(32), "stellar:pubnet");
    expect(urls).toEqual([`https://horizon-testnet.stellar.org/accounts/${me.address}`, `https://my.horizon/accounts/${me.address}`, `https://h.example/transactions/${"ab".repeat(32)}`]);
    await expect(horizon({}).account(me.address, CHAIN)).rejects.toThrow(/no Horizon server/);
  });
});
