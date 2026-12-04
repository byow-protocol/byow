// The binary codec a verifier decodes and encodes with.
//
// A transaction blob is only meaningful against a set of definitions: which field has which code, which
// transaction type has which number. xrpl.js carries the XRP Ledger's. Xahau, a fork of it, has its own types
// (ClaimReward, SetHook, Invoke, URITokenMint, Remit, ...) and reuses numbers the XRP Ledger gave to other
// things: 47 is URITokenBuy on Xahau and XChainModifyBridge on the XRP Ledger. xrpl.js's `decode` takes no
// definitions, and this package imports only from `xrpl` (a strict installer does not hoist its sub-packages),
// so a site that verifies Xahau transactions hands in a codec built with Xahau's definitions. See the README.

import { decode, encode, encodeForSigning } from "xrpl";

export interface Codec {
  /** Hex blob to the transaction's JSON. Throws on what it cannot read. */
  decode(blob: string): Record<string, unknown>;
  /** The transaction's JSON to its canonical blob (upper-case hex). */
  encode(tx: Record<string, unknown>): string;
  /** The bytes a signature covers, as hex. */
  encodeForSigning(tx: Record<string, unknown>): string;
}

/** The XRP Ledger's definitions, as xrpl.js has them. Also right for every transaction type the two ledgers share. */
export const defaultCodec: Codec = {
  decode: (blob) => decode(blob) as Record<string, unknown>,
  encode: (tx) => encode(tx as unknown as Parameters<typeof encode>[0]),
  encodeForSigning: (tx) => encodeForSigning(tx as unknown as Parameters<typeof encodeForSigning>[0]),
};

/** What `codec` may be wherever an API takes one: a codec, or a function that picks one for a chain (undefined means the default). */
export type CodecChoice = Codec | ((chain: string) => Codec | undefined);

export const isCodec = (x: unknown): x is Codec =>
  typeof x === "object" && x !== null && typeof (x as Codec).decode === "function" && typeof (x as Codec).encode === "function" && typeof (x as Codec).encodeForSigning === "function";

export function assertCodec(x: unknown): Codec {
  if (!isCodec(x)) throw new TypeError("codec must be { decode(blob), encode(tx), encodeForSigning(tx) }, for example xahau-binary-codec");
  return x;
}
