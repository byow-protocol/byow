// Stellar transactions as bytes (XDR). Two separate jobs:
//   - splitting an envelope into what is signed and the signatures, for any transaction at all, so that "the wallet added
//     a signature and touched nothing else" can be checked without understanding the transaction;
//   - reading the everyday operations, so that a wallet can show them and a server can match a payment to an invoice.
// What is not read here is never guessed at. The hash is noble's. The layout is stellar-xdr's Stellar-transaction.x.

import { sha256 } from "@noble/hashes/sha2.js";
import { VERSION, accountKey, decodeKey, encodeKey } from "./strkey.js";

const utf8 = new TextEncoder();
export const ENVELOPE_TX = 2;
export const ENVELOPE_FEE_BUMP = 5;

export interface Signature {
  /** The last four bytes of the key that signed. */
  hint: Uint8Array;
  signature: Uint8Array;
}
export interface Envelope {
  type: typeof ENVELOPE_TX | typeof ENVELOPE_FEE_BUMP;
  /** The envelope up to its signatures: the type and the transaction. Signing covers the network and exactly these bytes. */
  signed: Uint8Array;
  signatures: Signature[];
}

const uint32 = (b: Uint8Array, at: number): number => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** A list of signatures from `at` to the end, and nothing after it. null when it is not one. Every entry is 72 bytes. */
export function signaturesFrom(b: Uint8Array, at: number): Signature[] | null {
  const rest = b.length - at - 4;
  if (at < 0 || rest < 0 || rest % 72 !== 0 || rest / 72 > 20 || uint32(b, at) !== rest / 72) return null;
  const out: Signature[] = [];
  for (let i = at + 4; i < b.length; i += 72) {
    if (uint32(b, i + 4) !== 64) return null;
    out.push({ hint: b.slice(i, i + 4), signature: b.slice(i + 8, i + 72) });
  }
  return out;
}

/**
 * Split an envelope without reading the transaction in it. Throws a TypeError when it is not a current envelope, or when it can be
 * split in more than one way (which no real one can be, short of somebody making it so).
 */
export function splitEnvelope(b: Uint8Array): Envelope {
  const type = b.length >= 8 && b.length % 4 === 0 ? uint32(b, 0) : -1; // everything in XDR is a multiple of four bytes
  if (type === 0) throw new TypeError("this is the transaction format from before 2020: build it with a current SDK");
  if (type !== ENVELOPE_TX && type !== ENVELOPE_FEE_BUMP) throw new TypeError("not a transaction envelope");
  const found: Envelope[] = [];
  for (let n = 0; n <= 20; n++) {
    const at = b.length - 4 - 72 * n;
    const signatures = at > 4 ? signaturesFrom(b, at) : null;
    if (signatures) found.push({ type, signed: b.slice(0, at), signatures });
  }
  if (found.length !== 1) throw new TypeError(found.length ? "the envelope can be read in more than one way" : "the envelope does not end in a list of signatures");
  return found[0]!;
}

/** The 32 bytes a signature covers, which is also the transaction's id. */
export function transactionHash(signed: Uint8Array, passphrase: string): Uint8Array {
  return sha256(Uint8Array.of(...sha256(utf8.encode(passphrase)), ...signed));
}

/** An envelope with signatures added after the ones it has. */
export function withSignatures(e: Envelope, added: Signature[]): Uint8Array {
  const all = [...e.signatures, ...added];
  if (all.length > 20) throw new TypeError("a transaction holds at most 20 signatures");
  const w = new Writer();
  w.uint32(all.length);
  for (const s of all) w.raw(s.hint).uint32(64).raw(s.signature);
  return Uint8Array.of(...e.signed, ...w.bytes());
}

/** Is `after` the same transaction as `before`, its signatures all still there, with at least one more? Returns the new ones, or why not. */
export function addedSignatures(before: Envelope, after: Uint8Array): Signature[] | string {
  if (!equal(after.subarray(0, before.signed.length), before.signed)) return "the wallet changed the transaction";
  const all = signaturesFrom(after, before.signed.length);
  if (!all) return "the signed envelope is malformed";
  const had = before.signatures;
  if (all.length < had.length || !had.every((s, i) => equal(s.hint, all[i]!.hint) && equal(s.signature, all[i]!.signature))) return "the wallet dropped a signature that was already there";
  return all.length > had.length ? all.slice(had.length) : "the wallet added no signature";
}

// ---------------------------------------------------------------------------------------------
// Reading a transaction

export class Unreadable extends Error {
  constructor(
    message: string,
    /** The operation this reader does not know, by name, when that is the reason. */
    readonly operation?: string,
  ) {
    super(message);
  }
}

class Reader {
  at = 0;
  constructor(readonly b: Uint8Array) {}
  raw(n: number): Uint8Array {
    if (this.at + n > this.b.length) throw new Unreadable("the transaction is cut short");
    return this.b.slice(this.at, (this.at += n));
  }
  uint32(): number {
    return uint32(this.raw(4), 0);
  }
  uint64(): bigint {
    const b = this.raw(8);
    return (BigInt(uint32(b, 0)) << 32n) | BigInt(uint32(b, 4));
  }
  int64(): bigint {
    return BigInt.asIntN(64, this.uint64());
  }
  opaque(max: number): Uint8Array {
    const n = this.uint32();
    if (n > max) throw new Unreadable("a field is longer than it may be");
    const b = this.raw(n);
    if (this.raw((4 - (n % 4)) % 4).some((x) => x !== 0)) throw new Unreadable("padding is not zero");
    return b;
  }
  optional<T>(read: () => T): T | undefined {
    const has = this.uint32();
    if (has > 1) throw new Unreadable("a yes or no is neither");
    return has ? read() : undefined;
  }
  account(): string {
    if (this.uint32() !== 0) throw new Unreadable("an account has a kind of key this does not know");
    return encodeKey(VERSION.account, this.raw(32));
  }
  muxed(): string {
    const type = this.uint32();
    if (type === 0) return encodeKey(VERSION.account, this.raw(32));
    if (type !== 0x100) throw new Unreadable("an account has a kind of key this does not know");
    const id = this.raw(8);
    return encodeKey(VERSION.muxed, Uint8Array.of(...this.raw(32), ...id));
  }
  asset(): Asset {
    const type = this.uint32();
    if (type === 0) return "native";
    if (type !== 1 && type !== 2) throw new Unreadable("an asset is of a kind this does not know");
    const code = String.fromCharCode(...this.raw(type === 1 ? 4 : 12)).replace(/\0+$/, ""); // byte for byte: a text decoder would drop some
    if (!/^[A-Za-z0-9]+$/.test(code) || (type === 2 && code.length < 5)) throw new Unreadable("an asset code is not letters and digits");
    return { code, issuer: this.account() };
  }
  price(): string {
    const [n, d] = [this.uint32() | 0, this.uint32() | 0];
    return `${n}/${d}`;
  }
}

/** The network's own coin, or a token: its code means nothing without its issuer. */
export type Asset = "native" | { code: string; issuer: string };
export type Memo = { type: "none" } | { type: "text"; /** The bytes; usually UTF-8. */ value: Uint8Array } | { type: "id"; value: bigint } | { type: "hash" | "return"; value: Uint8Array };

/** Amounts are in the smallest unit, 10^-7. `source` is there when the operation acts for an account other than the transaction's. */
export type Operation = { source?: string } & (
  | { type: "createAccount"; destination: string; startingBalance: bigint }
  | { type: "payment"; destination: string; asset: Asset; amount: bigint }
  | { type: "pathPaymentStrictReceive"; sendAsset: Asset; sendMax: bigint; destination: string; destAsset: Asset; destAmount: bigint; path: Asset[] }
  | { type: "pathPaymentStrictSend"; sendAsset: Asset; sendAmount: bigint; destination: string; destAsset: Asset; destMin: bigint; path: Asset[] }
  | { type: "manageSellOffer" | "manageBuyOffer"; selling: Asset; buying: Asset; amount: bigint; price: string; offerId: bigint }
  | { type: "createPassiveSellOffer"; selling: Asset; buying: Asset; amount: bigint; price: string }
  | { type: "changeTrust"; asset: Asset; limit: bigint }
  | { type: "manageData"; name: Uint8Array; value: Uint8Array | undefined }
);

/** The names the Stellar SDKs use, in the order of their numbers. */
export const OPERATIONS: readonly string[] = [
  "createAccount", "payment", "pathPaymentStrictReceive", "manageSellOffer", "createPassiveSellOffer", "setOptions", "changeTrust", "allowTrust", "accountMerge", "inflation",
  "manageData", "bumpSequence", "manageBuyOffer", "pathPaymentStrictSend", "createClaimableBalance", "claimClaimableBalance", "beginSponsoringFutureReserves",
  "endSponsoringFutureReserves", "revokeSponsorship", "clawback", "clawbackClaimableBalance", "setTrustLineFlags", "liquidityPoolDeposit", "liquidityPoolWithdraw",
  "invokeHostFunction", "extendFootprintTtl", "restoreFootprint",
];

export interface Transaction {
  source: string;
  /** The most it can cost, in 10^-7 of the coin. */
  fee: bigint;
  sequence: bigint;
  /** Unix seconds after which the network will not take it. 0 or undefined: never expires. */
  maxTime?: bigint;
  minTime?: bigint;
  memo: Memo;
  operations: Operation[];
  /** Present for a fee bump: who pays, for the transaction described here. */
  feeSource?: string;
}

function operation(r: Reader): Operation {
  const source = r.optional(() => r.muxed());
  const of = source === undefined ? {} : { source };
  const type = r.uint32();
  const path = (): Asset[] => {
    const n = r.uint32();
    if (n > 5) throw new Unreadable("a path is longer than it may be");
    return Array.from({ length: n }, () => r.asset());
  };
  switch (type) {
    case 0:
      return { ...of, type: "createAccount", destination: r.account(), startingBalance: r.int64() };
    case 1:
      return { ...of, type: "payment", destination: r.muxed(), asset: r.asset(), amount: r.int64() };
    case 2:
      return { ...of, type: "pathPaymentStrictReceive", sendAsset: r.asset(), sendMax: r.int64(), destination: r.muxed(), destAsset: r.asset(), destAmount: r.int64(), path: path() };
    case 13:
      return { ...of, type: "pathPaymentStrictSend", sendAsset: r.asset(), sendAmount: r.int64(), destination: r.muxed(), destAsset: r.asset(), destMin: r.int64(), path: path() };
    case 3:
    case 12:
      return { ...of, type: type === 3 ? "manageSellOffer" : "manageBuyOffer", selling: r.asset(), buying: r.asset(), amount: r.int64(), price: r.price(), offerId: r.int64() };
    case 4:
      return { ...of, type: "createPassiveSellOffer", selling: r.asset(), buying: r.asset(), amount: r.int64(), price: r.price() };
    case 6:
      return { ...of, type: "changeTrust", asset: r.asset(), limit: r.int64() };
    case 10:
      return { ...of, type: "manageData", name: r.opaque(64), value: r.optional(() => r.opaque(64)) };
    default: {
      const name = OPERATIONS[type] ?? `operation ${type}`;
      throw new Unreadable(`${name} is not an operation this can read`, name);
    }
  }
}

function transaction(r: Reader): Transaction {
  const source = r.muxed();
  const fee = BigInt(r.uint32());
  const sequence = r.int64();
  const tx: Transaction = { source, fee, sequence, memo: { type: "none" }, operations: [] };
  const bounds = () => {
    tx.minTime = r.uint64();
    tx.maxTime = r.uint64();
  };
  const cond = r.uint32();
  if (cond === 1) bounds();
  else if (cond === 2) {
    r.optional(bounds);
    // The other conditions only ever narrow when it can apply, except extra signers, and all of them are rare. Not shown means not read.
    if (r.optional(() => r.raw(8)) || r.optional(() => r.raw(8)) || r.uint64() !== 0n || r.uint32() !== 0 || r.uint32() !== 0) throw new Unreadable("the transaction has conditions this cannot read");
  } else if (cond !== 0) throw new Unreadable("the transaction has conditions this cannot read");
  const memo = r.uint32();
  if (memo === 1) tx.memo = { type: "text", value: r.opaque(28) };
  else if (memo === 2) tx.memo = { type: "id", value: r.uint64() };
  else if (memo === 3 || memo === 4) tx.memo = { type: memo === 3 ? "hash" : "return", value: r.raw(32) };
  else if (memo !== 0) throw new Unreadable("the memo is of a kind this does not know");
  const n = r.uint32();
  if (n === 0 || n > 100) throw new Unreadable("a transaction has 1 to 100 operations");
  for (let i = 0; i < n; i++) tx.operations.push(operation(r));
  if (r.uint32() !== 0) throw new Unreadable("the transaction carries contract data this cannot read");
  return tx;
}

/** The most a transaction can cost, whatever it does: that part is readable even when the rest is not. */
export function feeOf(e: Envelope): bigint {
  const r = new Reader(e.signed);
  r.uint32(); // the type
  r.muxed(); // who pays
  return e.type === ENVELOPE_FEE_BUMP ? r.int64() : BigInt(r.uint32());
}

/** Read what an envelope does. Throws Unreadable for anything this does not know completely, and never returns part of one. */
export function readTransaction(e: Envelope): Transaction {
  const r = new Reader(e.signed);
  r.uint32(); // the type
  let tx: Transaction;
  if (e.type === ENVELOPE_FEE_BUMP) {
    const feeSource = r.muxed();
    const fee = r.int64();
    if (r.uint32() !== ENVELOPE_TX) throw new Unreadable("the transaction inside is of a kind this does not know");
    tx = { ...transaction(r), feeSource, fee };
    const signatures = r.uint32();
    if (signatures > 20) throw new Unreadable("the transaction inside has too many signatures");
    for (let i = 0; i < signatures; i++) {
      r.raw(4);
      r.opaque(64);
    }
    if (r.uint32() !== 0) throw new Unreadable("the transaction has an extension this does not know");
  } else tx = transaction(r);
  if (r.at !== e.signed.length) throw new Unreadable("there is something after the transaction");
  return tx;
}

// ---------------------------------------------------------------------------------------------
// Writing one

class Writer {
  private readonly parts: Uint8Array[] = [];
  raw(b: Uint8Array): this {
    this.parts.push(b);
    return this;
  }
  uint32(n: number): this {
    return this.raw(Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n));
  }
  uint64(n: bigint): this {
    const v = BigInt.asUintN(64, n);
    return this.uint32(Number(v >> 32n)).uint32(Number(v & 0xffffffffn));
  }
  opaque(b: Uint8Array): this {
    return this.uint32(b.length).raw(b).raw(new Uint8Array((4 - (b.length % 4)) % 4));
  }
  destination(address: string): this {
    const key = accountKey(address);
    if (key) return this.uint32(0).raw(key);
    const muxed = decodeKey(VERSION.muxed, address)!;
    return this.uint32(0x100).raw(muxed.subarray(32)).raw(muxed.subarray(0, 32));
  }
  asset(a: Asset): this {
    if (a === "native") return this.uint32(0);
    const size = a.code.length <= 4 ? 4 : 12;
    const code = new Uint8Array(size);
    code.set(utf8.encode(a.code));
    return this.uint32(size === 4 ? 1 : 2).raw(code).destination(a.issuer);
  }
  bytes(): Uint8Array {
    return Uint8Array.from(this.parts.flatMap((p) => [...p]));
  }
}

export interface PaymentFields {
  source: string;
  sequence: bigint;
  fee: number;
  maxTime: bigint;
  memo: Memo;
  destination: string;
  asset: Asset;
  amount: bigint;
}

/** One payment, unsigned, as an envelope. */
export function writePayment(p: PaymentFields): Uint8Array {
  const w = new Writer().uint32(ENVELOPE_TX).destination(p.source).uint32(p.fee).uint64(p.sequence).uint32(1).uint64(0n).uint64(p.maxTime);
  w.uint32({ none: 0, text: 1, id: 2, hash: 3, return: 4 }[p.memo.type]);
  if (p.memo.type === "text") w.opaque(p.memo.value);
  else if (p.memo.type === "id") w.uint64(p.memo.value);
  else if (p.memo.type !== "none") w.raw(p.memo.value);
  return w.uint32(1).uint32(0).uint32(1).destination(p.destination).asset(p.asset).uint64(p.amount).uint32(0).uint32(0).bytes();
}
