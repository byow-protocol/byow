// Signed messages on Bitcoin (BIP-322, version 2.1.0). Signing a message is signing a transaction that can never exist: its
// one input spends an output of another transaction that does not exist either, and the message is hashed into that.
//
// Verified here: addresses held by one key, which is what wallets give people (native segwit, taproot by its key, segwit inside
// P2SH, and the old P2PKH). A multisig or a script address is answered "cannot tell", never "yes".

import { OutScript, RawTx, RawWitness, SigHash, Transaction } from "@scure/btc-signer";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { fromBase64, toBase64 } from "../base64.js";
import { sameBytes, type ParsedAddress } from "./address.js";

const concat = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap((p) => [...p]));
const sha256x2 = (b: Uint8Array): Uint8Array => sha256(sha256(b));
export const hash160 = (b: Uint8Array): Uint8Array => ripemd160(sha256(b));
const le32 = (n: number): Uint8Array => Uint8Array.of(n, n >>> 8, n >>> 16, n >>> 24);
/** Scripts here are far below the 253 bytes where a length needs more than one. */
const sized = (b: Uint8Array): Uint8Array => concat(Uint8Array.of(b.length), b);

const OPTIONS = { allowUnknownVersion: true, allowUnknownInputs: true, allowUnknownOutputs: true, disableScriptCheck: true } as const;
const OP_RETURN = Uint8Array.of(0x6a);

export const messageHash = (message: string): Uint8Array => schnorr.utils.taggedHash("BIP0322-signed-message", new TextEncoder().encode(message));

/** The id (as people write it) of the transaction that would pay `script`, if it existed. */
export function toSpendId(message: string, script: Uint8Array): Uint8Array {
  const input = concat(new Uint8Array(32), le32(0xffffffff), sized(concat(Uint8Array.of(0, 32), messageHash(message))), le32(0));
  return sha256x2(concat(le32(0), Uint8Array.of(1), input, Uint8Array.of(1), new Uint8Array(8), sized(script), le32(0))).reverse();
}

/** The transaction that is signed, with nothing signed yet. */
export function toSign(message: string, script: Uint8Array): Transaction {
  const tx = new Transaction({ version: 0, ...OPTIONS });
  tx.addInput({ txid: toSpendId(message, script), index: 0, sequence: 0, witnessUtxo: { amount: 0n, script } });
  tx.addOutput({ script: OP_RETURN, amount: 0n });
  return tx;
}

const pkhScript = (hash: Uint8Array): Uint8Array => OutScript.encode({ type: "pkh", hash } as never);

/** What an ECDSA key signs for a segwit input locked to its hash. */
export const segwitHash = (tx: Transaction, index: number, keyHash: Uint8Array, amount: bigint): Uint8Array => tx.preimageWitnessV0(index, pkhScript(keyHash), SigHash.ALL, amount);
/** What a taproot key signs. It covers the amounts and scripts of every input. */
export const taprootHash = (tx: Transaction, index: number, scripts: Uint8Array[], sighash: number, amounts: bigint[]): Uint8Array => tx.preimageWitnessV1(index, scripts, sighash, amounts);

/** A DER signature that covers everything (SIGHASH_ALL), by this compressed key. As strict as the network's own rules. */
export function ecdsaValid(signature: Uint8Array | undefined, hash: Uint8Array, key: Uint8Array | undefined): boolean {
  if (!signature || signature.length < 9 || signature.at(-1) !== SigHash.ALL || !key) return false;
  try {
    return secp256k1.verify(signature.subarray(0, -1), hash, key, { prehash: false, lowS: true, format: "der" });
  } catch {
    return false;
  }
}
export function schnorrValid(signature: Uint8Array, hash: Uint8Array, key: Uint8Array): boolean {
  try {
    return schnorr.verify(signature, hash, key);
  } catch {
    return false;
  }
}

export type MessageCheck = { ok: true } | { ok: false; reason: string };

/** Does this signature, in any form wallets use today, say that the holder of this address signed this message? Never throws. */
export function verifyMessage(a: ParsedAddress, message: string, signature: unknown): MessageCheck {
  const r = readMessage(a, message, signature);
  return r.ok && r.from ? { ok: false, reason: "the signature only holds from some later time" } : r;
}

/** The same, with BIP-322's third answer: a valid signature can say that it only holds from a certain time on. */
export function readMessage(a: ParsedAddress, message: string, signature: unknown): { ok: true; from?: { lockTime: number; sequence: number } } | { ok: false; reason: string } {
  const no = (reason: string): MessageCheck => ({ ok: false, reason });
  if (typeof signature !== "string" || signature.length > 20_000) return no("the signature is not text");
  // The prefix says which form it is. Wallets from before the standard settled (2026) leave it out.
  const form = /^(smp|ful|pof)/.exec(signature)?.[1];
  if (form === "pof") return no("a proof of funds is not a signed message");
  const bytes = fromBase64(form ? signature.slice(3) : signature);
  if (!bytes?.length) return no("the signature is not base64");
  try {
    if (form !== "ful" && a.lock.type === "pkh" && bytes.length === 65) return legacy(a, message, bytes) ? { ok: true } : no("the signature does not verify");
    const native = a.lock.type === "wpkh" || a.lock.type === "tr";
    if (form === "smp" || (form === undefined && native)) {
      if (!native) return a.lock.type === "wsh" ? no(CANNOT_TELL) : no("this kind of address needs the full form of signature");
      return checkInput(a, toSign(message, a.script), RawWitness.decode(bytes), undefined);
    }
    if (form === undefined && a.lock.type === "sh") {
      // Until 2026 the short form was allowed here too. It leaves out the script the address hides, which follows from the key.
      const witness = shortForm(bytes);
      if (witness?.[1]) return checkInput(a, toSign(message, a.script), witness, Uint8Array.of(22, 0, 20, ...hash160(witness[1])));
    }
    const tx = Transaction.fromRaw(bytes, OPTIONS);
    const input = tx.inputsLength === 1 ? tx.getInput(0) : undefined;
    const output = tx.outputsLength === 1 ? tx.getOutput(0) : undefined;
    if (!input?.txid || !sameBytes(input.txid, toSpendId(message, a.script)) || input.index !== 0) return no("the signature is over another message, or for another address");
    if (output?.amount !== 0n || !output.script || !sameBytes(output.script, OP_RETURN) || (tx.version !== 0 && tx.version !== 2)) return no("the signature is not over a message");
    const r = checkInput(a, tx, input.finalScriptWitness ?? [], input.finalScriptSig);
    return r.ok && (tx.lockTime || input.sequence) ? { ok: true, from: { lockTime: tx.lockTime, sequence: input.sequence ?? 0 } } : r;
  } catch {
    return no("the signature is malformed");
  }
}

const CANNOT_TELL = "this check does not read multisig and script addresses";

/** A signature and a key, when that is all these bytes are. */
function shortForm(bytes: Uint8Array): Uint8Array[] | null {
  try {
    const witness = RawWitness.decode(bytes);
    return witness.length === 2 && witness[1]!.length === 33 ? witness : null;
  } catch {
    return null;
  }
}

function checkInput(a: ParsedAddress, tx: Transaction, witness: Uint8Array[], scriptSig: Uint8Array | undefined): MessageCheck {
  const { lock } = a;
  const yes = (b: boolean): MessageCheck => (b ? { ok: true } : { ok: false, reason: "the signature does not verify" });
  if (lock.type === "tr") {
    const [signature, ...more] = witness;
    if (!signature || scriptSig?.length) return yes(false);
    if (more.length) return { ok: false, reason: CANNOT_TELL }; // a script in the tree, or an annex
    const sighash = signature.length === 65 ? signature[64]! : SigHash.DEFAULT;
    if (signature.length === 65 ? sighash !== SigHash.ALL : signature.length !== 64) return yes(false);
    return yes(schnorrValid(signature.subarray(0, 64), taprootHash(tx, 0, [a.script], sighash, [0n]), lock.pubkey));
  }
  let hash: Uint8Array;
  if (lock.type === "wpkh") {
    if (scriptSig?.length) return yes(false);
    hash = lock.hash;
  } else if (lock.type === "sh") {
    // The script the address hides has to be shown: 0x16, then "witness version 0, this key hash".
    const redeem = scriptSig?.length === 23 && scriptSig[0] === 22 ? scriptSig.subarray(1) : undefined;
    if (!redeem || redeem[0] !== 0 || redeem[1] !== 20) return { ok: false, reason: CANNOT_TELL };
    if (!sameBytes(hash160(redeem), lock.hash)) return yes(false);
    hash = redeem.subarray(2);
  } else if (lock.type === "pkh") {
    const items = scriptSig && !witness.length ? pushes(scriptSig) : null;
    if (items?.length !== 2) return yes(false);
    const [signature, key] = items as [Uint8Array, Uint8Array];
    return yes(sameBytes(hash160(key), lock.hash) && ecdsaValid(signature, oldHash(tx, 0, a.script), key));
  } else return { ok: false, reason: CANNOT_TELL };
  const [signature, key, ...more] = witness;
  if (!key || more.length || key.length !== 33 || !sameBytes(hash160(key), hash)) return yes(false);
  return yes(ecdsaValid(signature, segwitHash(tx, 0, hash, 0n), key));
}

/** The items a script pushes, when pushing (at most 75 bytes at a time) is all it does. */
export function pushes(script: Uint8Array): Uint8Array[] | null {
  const out: Uint8Array[] = [];
  for (let i = 0; i < script.length; ) {
    const n = script[i]!;
    if (n < 1 || n > 75 || i + 1 + n > script.length) return null;
    out.push(script.slice(i + 1, i + 1 + n));
    i += 1 + n;
  }
  return out;
}

/** What was signed before segwit (SIGHASH_ALL): the transaction, with the coin's script where this input's signature goes. */
export function oldHash(tx: Transaction, index: number, script: Uint8Array): Uint8Array {
  const { version, lockTime, inputs, outputs } = RawTx.decode(tx.unsignedTx);
  const bare = { segwitFlag: false, version, lockTime, outputs, inputs: inputs.map((input, i) => ({ ...input, finalScriptSig: i === index ? script : new Uint8Array() })), witnesses: undefined };
  return sha256x2(concat(RawTx.encode(bare as never), le32(SigHash.ALL)));
}

/** The signmessage of Bitcoin's first wallets, for the addresses that begin with 1: 65 bytes the key is recovered from. */
function legacy(a: ParsedAddress, message: string, bytes: Uint8Array): boolean {
  const head = bytes[0]! - 27;
  if (head < 0 || head > 7 || a.lock.type !== "pkh") return false;
  const text = new TextEncoder().encode(message);
  const size = text.length < 253 ? Uint8Array.of(text.length) : text.length <= 0xffff ? Uint8Array.of(253, text.length, text.length >>> 8) : concat(Uint8Array.of(254), le32(text.length));
  const hash = sha256x2(concat(sized(new TextEncoder().encode("Bitcoin Signed Message:\n")), size, text));
  const key = secp256k1.Signature.fromBytes(concat(Uint8Array.of(head & 3), bytes.subarray(1)), "recovered").recoverPublicKey(hash);
  return sameBytes(hash160(key.toBytes(head >= 4)), a.lock.hash);
}

/** A native segwit or taproot signature as text. */
export const simpleSignature = (witness: Uint8Array[]): string => "smp" + toBase64(RawWitness.encode(witness));
/** Any other: the whole signed transaction as text. */
export const fullSignature = (tx: Transaction): string => "ful" + toBase64(tx.extract());
