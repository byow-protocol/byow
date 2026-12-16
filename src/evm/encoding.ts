// EVM bytes: hex, quantities, addresses, RLP and signed transactions. Everything here is strict in what it reads, so that
// one transaction has one spelling and the hash computed here is the one the network will use.
// The curve and the hash are noble's (audited, no dependencies of their own). Nothing here holds a key.

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

// ---------------------------------------------------------------------------------------------
// Hex

const HEX: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

export function toHex(b: Uint8Array): string {
  let s = "0x";
  for (const x of b) s += HEX[x];
  return s;
}

/** 0x-prefixed whole bytes. */
export const isHex = (v: unknown, maxBytes = 256 * 1024): v is string => typeof v === "string" && v.length % 2 === 0 && v.length <= 2 + maxBytes * 2 && /^0x[0-9a-fA-F]*$/.test(v);

export function fromHex(hex: string): Uint8Array {
  if (!isHex(hex, Infinity)) throw new TypeError("not hex");
  const out = new Uint8Array(hex.length / 2 - 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export const keccak = (b: Uint8Array): Uint8Array => keccak_256(b);
export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

export const MAX_UINT256 = (1n << 256n) - 1n;

/** A number as JSON-RPC writes it: 0x, no leading zeros. */
export const toQuantity = (n: bigint): string => "0x" + n.toString(16);

/** Strict: null for anything that is not how JSON-RPC writes a uint256. */
export function parseQuantity(v: unknown): bigint | null {
  if (typeof v !== "string" || !/^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(v)) return null;
  return BigInt(v);
}

/** For what other people's software sends where a chain id belongs: hex, decimal text or a number. null when it is none. */
export function looseInteger(v: unknown): bigint | null {
  if (typeof v === "number" ? !Number.isSafeInteger(v) || v < 0 : typeof v !== "string" || !/^(0x[0-9a-fA-F]{1,64}|\d{1,78})$/.test(v)) return null;
  return BigInt(v as string | number);
}

const minimal = (n: bigint): Uint8Array => (n === 0n ? new Uint8Array() : fromHex("0x" + (n.toString(16).length % 2 ? "0" : "") + n.toString(16)));

/** A uint256 as 32 bytes. */
export function word(n: bigint): Uint8Array {
  return fromHex("0x" + n.toString(16).padStart(64, "0"));
}

// ---------------------------------------------------------------------------------------------
// Addresses

/** The address with its EIP-55 checksum, which is the capitalisation. */
export function checksumAddress(address: string): string {
  const lower = address.slice(2).toLowerCase();
  const hash = keccak(utf8(lower));
  let out = "0x";
  for (let i = 0; i < 40; i++) out += (hash[i >> 1]! >> (i % 2 ? 0 : 4)) & 8 ? lower[i]!.toUpperCase() : lower[i]!;
  return out;
}

/**
 * An address, with its checksum verified when it has one. All lower or all upper case carries none; mixed case does, and a
 * wrong one means a mistyped or altered address.
 */
export function isAddress(v: unknown): v is string {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(v)) return false;
  const body = v.slice(2);
  return body === body.toLowerCase() || body === body.toUpperCase() || checksumAddress(v) === v;
}

export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// ---------------------------------------------------------------------------------------------
// Signatures

/** The signer of a 32-byte hash, from a 65-byte signature (r, s, and v as 27/28 or 0/1). null when it is not one. */
export function recoverAddress(hash: Uint8Array, signature: Uint8Array): string | null {
  if (signature.length !== 65 || hash.length !== 32) return null;
  const v = signature[64]!;
  const parity = v >= 27 ? v - 27 : v;
  if (parity !== 0 && parity !== 1) return null;
  try {
    // noble's "recovered" format leads with the parity. Any valid s is accepted here, as ecrecover does.
    const key = secp256k1.Signature.fromBytes(concat(Uint8Array.of(parity), signature.subarray(0, 64)), "recovered").recoverPublicKey(hash).toBytes(false);
    return checksumAddress(toHex(keccak(key.subarray(1)).subarray(12)));
  } catch {
    return null;
  }
}

/** What personal_sign signs: ERC-191, the prefix and the length in front of the bytes, hashed. */
export function hashMessage(message: string | Uint8Array): Uint8Array {
  const bytes = typeof message === "string" ? utf8(message) : message;
  return keccak(concat(utf8(`\x19Ethereum Signed Message:\n${bytes.length}`), bytes));
}

// ---------------------------------------------------------------------------------------------
// RLP

export type Rlp = Uint8Array | Rlp[];

function rlpHead(offset: number, length: number): Uint8Array {
  if (length < 56) return Uint8Array.of(offset + length);
  const size = minimal(BigInt(length));
  return concat(Uint8Array.of(offset + 55 + size.length), size);
}

export function rlpEncode(x: Rlp): Uint8Array {
  if (Array.isArray(x)) {
    const body = concat(...x.map(rlpEncode));
    return concat(rlpHead(0xc0, body.length), body);
  }
  return x.length === 1 && x[0]! < 0x80 ? x : concat(rlpHead(0x80, x.length), x);
}

/** Strict: throws on anything but the one canonical encoding, trailing bytes included. */
export function rlpDecode(b: Uint8Array): Rlp {
  const fail = (): never => {
    throw new TypeError("not canonical RLP");
  };
  const read = (at: number, end: number, depth: number): [Rlp, number] => {
    if (at >= end || depth > 8) return fail();
    const first = b[at]!;
    if (first < 0x80) return [b.slice(at, at + 1), at + 1];
    const list = first >= 0xc0;
    const short = first - (list ? 0xc0 : 0x80);
    let from = at + 1;
    let length = short;
    if (short > 55) {
      const size = short - 55;
      if (size > 4 || from + size > end || b[from] === 0) return fail();
      length = 0;
      for (let i = 0; i < size; i++) length = length * 256 + b[from + i]!;
      if (length < 56) return fail();
      from += size;
    }
    const to = from + length;
    if (to > end) return fail();
    if (!list) {
      if (length === 1 && b[from]! < 0x80) return fail(); // a small byte encodes as itself
      return [b.slice(from, to), to];
    }
    const items: Rlp[] = [];
    for (let i = from; i < to; ) {
      const [item, next] = read(i, to, depth + 1);
      items.push(item);
      i = next;
    }
    return [items, to];
  };
  const [value, end] = read(0, b.length, 0);
  return end === b.length ? value : fail();
}

// ---------------------------------------------------------------------------------------------
// Transactions

export interface AccessListEntry {
  address: string;
  storageKeys: string[];
}

/** A transaction with nothing left to fill. `type` 2 is EIP-1559; 0 is for chains without it; 1 adds an access list to 0. */
export interface FullTx {
  type: 0 | 1 | 2;
  chainId: bigint;
  nonce: bigint;
  gas: bigint;
  /** null creates a contract. */
  to: string | null;
  value: bigint;
  data: string;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  accessList: AccessListEntry[];
}

const rlpAccessList = (list: AccessListEntry[]): Rlp => list.map((e) => [fromHex(e.address), e.storageKeys.map(fromHex)]);

function fields(tx: FullTx): Rlp[] {
  const tail = [tx.to === null ? new Uint8Array() : fromHex(tx.to), minimal(tx.value), fromHex(tx.data)];
  if (tx.type === 2) return [minimal(tx.chainId), minimal(tx.nonce), minimal(tx.maxPriorityFeePerGas!), minimal(tx.maxFeePerGas!), minimal(tx.gas), ...tail, rlpAccessList(tx.accessList)];
  if (tx.type === 1) return [minimal(tx.chainId), minimal(tx.nonce), minimal(tx.gasPrice!), minimal(tx.gas), ...tail, rlpAccessList(tx.accessList)];
  return [minimal(tx.nonce), minimal(tx.gasPrice!), minimal(tx.gas), ...tail];
}

/** The bytes whose keccak hash is signed. A type 0 transaction always names its chain (EIP-155). */
export function unsignedTx(tx: FullTx): Uint8Array {
  if (tx.type === 0) return rlpEncode([...fields(tx), minimal(tx.chainId), new Uint8Array(), new Uint8Array()]);
  return concat(Uint8Array.of(tx.type), rlpEncode(fields(tx)));
}

/** The transaction as it is submitted. `signature` is 65 bytes: r, s, and v as 27/28 or 0/1. */
export function signedTx(tx: FullTx, signature: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => minimal(BigInt(toHex(b)));
  const [r, s] = [int(signature.subarray(0, 32)), int(signature.subarray(32, 64))];
  const parity = BigInt(signature[64]! >= 27 ? signature[64]! - 27 : signature[64]!);
  if (tx.type === 0) return rlpEncode([...fields(tx), minimal(tx.chainId * 2n + 35n + parity), r, s]);
  return concat(Uint8Array.of(tx.type), rlpEncode([...fields(tx), minimal(parity), r, s]));
}

export interface DecodedTx {
  tx: FullTx;
  /** Recovered from the signature. */
  from: string;
  hash: string;
}

/**
 * Read a signed transaction (types 0, 1 and 2). Throws a TypeError that says why on anything the network would not take: a
 * spelling that is not canonical, a signature that is not valid, or one not bound to a chain.
 */
export function decodeTx(raw: Uint8Array): DecodedTx {
  const fail = (why: string): never => {
    throw new TypeError(why);
  };
  const type = raw[0]! >= 0xc0 ? 0 : raw[0] === 1 ? 1 : raw[0] === 2 ? 2 : fail("not a transaction type this check can read");
  const list = rlpDecode(type === 0 ? raw : raw.subarray(1));
  const size = type === 0 ? 9 : type === 1 ? 11 : 12;
  if (!Array.isArray(list) || list.length !== size) return fail("not a signed transaction");

  const bytes = (i: number): Uint8Array => (list[i] instanceof Uint8Array ? (list[i] as Uint8Array) : fail("a field has the wrong shape"));
  const int = (i: number): bigint => {
    const b = bytes(i);
    if (b.length > 32 || b[0] === 0) fail("a number is not canonical");
    return b.length ? BigInt(toHex(b)) : 0n;
  };
  const address = (i: number): string | null => {
    const b = bytes(i);
    if (b.length === 0) return null;
    return b.length === 20 ? checksumAddress(toHex(b)) : fail("an address is not 20 bytes");
  };
  const accessList = (i: number): AccessListEntry[] => {
    const l = list[i];
    if (!Array.isArray(l)) return fail("the access list has the wrong shape");
    return l.map((e) => {
      if (!Array.isArray(e) || e.length !== 2 || !(e[0] instanceof Uint8Array) || e[0].length !== 20 || !Array.isArray(e[1])) return fail("the access list has the wrong shape");
      return { address: checksumAddress(toHex(e[0])), storageKeys: e[1].map((k) => (k instanceof Uint8Array && k.length === 32 ? toHex(k) : fail("the access list has the wrong shape"))) };
    });
  };

  let tx: FullTx;
  let parity: bigint;
  let at: number; // of r
  if (type === 0) {
    const v = int(6);
    if (v < 37n) return fail("the signature is not bound to a chain"); // 27/28: valid on every chain at once
    parity = (v - 35n) % 2n;
    tx = { type, chainId: (v - 35n) / 2n, nonce: int(0), gasPrice: int(1), gas: int(2), to: address(3), value: int(4), data: toHex(bytes(5)), accessList: [] };
    at = 7;
  } else if (type === 1) {
    tx = { type, chainId: int(0), nonce: int(1), gasPrice: int(2), gas: int(3), to: address(4), value: int(5), data: toHex(bytes(6)), accessList: accessList(7) };
    parity = int(8);
    at = 9;
  } else {
    tx = { type, chainId: int(0), nonce: int(1), maxPriorityFeePerGas: int(2), maxFeePerGas: int(3), gas: int(4), to: address(5), value: int(6), data: toHex(bytes(7)), accessList: accessList(8) };
    parity = int(9);
    at = 10;
  }
  const [r, s] = [int(at), int(at + 1)];
  if (parity > 1n) return fail("the signature is malformed");
  if (s > secp256k1.Point.Fn.ORDER / 2n) return fail("the signature is not in the form the network accepts"); // EIP-2
  const from = recoverAddress(keccak(unsignedTx(tx)), concat(word(r), word(s), Uint8Array.of(Number(parity))));
  if (from === null) return fail("the signature is not valid");
  return { tx, from, hash: toHex(keccak(raw)) };
}
