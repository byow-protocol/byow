// Writes test/fixtures/stellar.json with Stellar's own SDK, which is not a dependency of this repo:
//   mkdir /tmp/s && cd /tmp/s && npm init -y && npm i --ignore-scripts @stellar/stellar-sdk@17.5.0
//   STELLAR_SDK=/tmp/s node test/fixtures/make-stellar.mjs
// Everything is derived from fixed seeds, so a run changes nothing unless the SDK does, except the two logins: the SDK puts a
// random nonce in each.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const at = path.resolve(process.env.STELLAR_SDK ?? ".");
const sdk = JSON.parse(fs.readFileSync(path.join(at, "node_modules/@stellar/stellar-sdk/package.json"), "utf8")).version;
const { Account, Asset, Claimant, Contract, Keypair, LiquidityPoolAsset, Memo, MuxedAccount, Networks, Operation: Op, TransactionBuilder, WebAuth, nativeToScVal } = createRequire(path.join(at, "x.js"))("@stellar/stellar-sdk");

const bytes = (tag) => createHash("sha256").update(`byow stellar fixture ${tag}`).digest();
const pair = (tag) => Keypair.fromRawEd25519Seed(bytes(tag));
const me = pair("me"), other = pair("other"), issuer = pair("issuer"), server = pair("server");
const USD = new Asset("USD", issuer.publicKey()), LONG = new Asset("LongToken12", issuer.publicKey());
const muxed = new MuxedAccount(new Account(other.publicKey(), "0"), "9223372036854775808").accountId();
const TIME = { minTime: "0", maxTime: "1797500000" };

const cases = [];
function add(name, ops, o = {}) {
  const passphrase = o.pubnet ? Networks.PUBLIC : Networks.TESTNET;
  const b = new TransactionBuilder(new Account((o.from ?? me).publicKey(), o.sequence ?? "41"), { fee: o.fee ?? "100", networkPassphrase: passphrase, ...(o.noLimit ? {} : { timebounds: o.time ?? TIME }), ...(o.memo ? { memo: o.memo } : {}) });
  for (const op of ops) b.addOperation(op);
  if (o.noLimit) b.setTimeout(0);
  o.more?.(b);
  const tx = b.build();
  record(name, tx, o, passphrase);
  return tx;
}
function record(name, tx, o, passphrase) {
  for (const k of o.signedBy ?? []) tx.sign(k);
  const xdr = tx.toXDR();
  const again = TransactionBuilder.fromXDR(xdr, passphrase);
  again.sign(me);
  cases.push({ name, chain: o.pubnet ? "stellar:pubnet" : "stellar:testnet", xdr, hash: Buffer.from(tx.hash()).toString("hex"), signed: again.toXDR(), ...(o.unreadable === undefined ? {} : { unreadable: o.unreadable }) });
}
const pay = (over = {}) => Op.payment({ destination: other.publicKey(), asset: Asset.native(), amount: "12.5", ...over });

add("payment", [pay()]);
add("payment on the public network", [pay()], { pubnet: true });
add("payment of a token", [pay({ asset: USD, amount: "0.0000001" })], { memo: Memo.text("invoice 42") });
add("payment of a token with a long code", [pay({ asset: LONG, amount: "922337203685.4775807" })], { memo: Memo.id("18446744073709551615") });
add("payment to a muxed account", [pay({ destination: muxed })], { memo: Memo.hash(bytes("hash")) });
add("payment for another account", [pay({ source: other.publicKey() })], { memo: Memo.return(bytes("return")) });
add("memo in another script", [pay()], { memo: Memo.text("ご注文 42") });
add("memo that is not text", [pay()], { memo: Memo.text(Buffer.from([0xff, 0x00, 0x41])) });
add("no time limit", [pay()], { noLimit: true });
add("not yet valid", [pay()], { time: { minTime: "1797400000", maxTime: "1797500000" } });
add("createAccount", [Op.createAccount({ destination: other.publicKey(), startingBalance: "2" })]);
add("path payments", [
  Op.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: "10", destination: other.publicKey(), destAsset: USD, destMin: "1.5", path: [LONG] }),
  Op.pathPaymentStrictReceive({ sendAsset: USD, sendMax: "10", destination: other.publicKey(), destAsset: Asset.native(), destAmount: "3", path: [] }),
]);
add("offers", [
  Op.manageSellOffer({ selling: Asset.native(), buying: USD, amount: "5", price: { n: 1, d: 4 }, offerId: "0" }),
  Op.manageBuyOffer({ selling: USD, buying: Asset.native(), buyAmount: "7", price: { n: 3, d: 2 }, offerId: "77" }),
  Op.createPassiveSellOffer({ selling: USD, buying: LONG, amount: "1", price: { n: 1, d: 1 } }),
  Op.manageSellOffer({ selling: Asset.native(), buying: USD, amount: "0", price: { n: 1, d: 1 }, offerId: "78" }),
]);
add("trust lines", [Op.changeTrust({ asset: USD }), Op.changeTrust({ asset: LONG, limit: "1000" }), Op.changeTrust({ asset: USD, limit: "0" })]);
add("data", [Op.manageData({ name: "config", value: "hello" }), Op.manageData({ name: "blob", value: Buffer.from([0, 255, 16]) }), Op.manageData({ name: "gone", value: null })]);
add("already signed by somebody else", [pay()], { signedBy: [other] });
record("a fee bump", TransactionBuilder.buildFeeBumpTransaction(other, "400", (() => { const t = new TransactionBuilder(new Account(me.publicKey(), "41"), { fee: "100", networkPassphrase: Networks.TESTNET, timebounds: TIME }).addOperation(pay()).build(); t.sign(me); return t; })(), Networks.TESTNET), {}, Networks.TESTNET);

const no = (op, o = {}) => ({ unreadable: op, ...o });
add("setOptions hands over an account", [Op.setOptions({ signer: { ed25519PublicKey: other.publicKey(), weight: 255 }, masterWeight: 0 })], no("setOptions"));
add("accountMerge gives everything away", [pay(), Op.accountMerge({ destination: other.publicKey() })], no("accountMerge"));
add("a liquidity pool share", [Op.changeTrust({ asset: new LiquidityPoolAsset(...[Asset.native(), USD].sort(Asset.compare), 30) })], no(""));
add("claimable balance", [Op.createClaimableBalance({ asset: Asset.native(), amount: "1", claimants: [new Claimant(other.publicKey())] })], no("createClaimableBalance"));
add("a contract call", [new Contract("CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA").call("swap", nativeToScVal(5, { type: "i128" }))], no("invokeHostFunction"));
add("bumpSequence", [Op.bumpSequence({ bumpTo: "99" })], no("bumpSequence"));
add("an extra signer condition", [pay()], no("", { more: (b) => b.setExtraSigners([other.publicKey()]) }));
add("a minimum sequence number", [pay()], no("", { more: (b) => b.setMinAccountSequence("5") }));

const login = (home, web) => WebAuth.buildChallengeTx(server, me.publicKey(), home, 300, Networks.TESTNET, web);
const RealDate = Date;
globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [1797400000_000])); } static now() { return 1797400000_000; } }; // the SDK stamps the time
const logins = Object.fromEntries([["site.example", "site.example"], ["anchor.example", "auth.anchor.example"]].map(([home, web]) => [home, login(home, web)]));
globalThis.Date = RealDate;

const out = { sdk, keys: Object.fromEntries(Object.entries({ me, other, issuer, server }).map(([k, p]) => [k, { seed: p.secret(), address: p.publicKey() }])), muxed, cases, logins };
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "stellar.json");
fs.writeFileSync(file, JSON.stringify(out, null, 1) + "\n");
console.log(`${cases.length} transactions, ${Object.keys(logins).length} logins, SDK ${sdk}`);
