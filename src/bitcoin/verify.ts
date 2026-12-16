// Verification on Bitcoin: what lets a site accept a wallet it has never heard of. A sign-in needs no node: the address is the
// key. Whether money arrived is the chain's to say, and checkPayment asks it. Optional peer dependency: @scure/btc-signer.

import { Transaction, p2tr } from "@scure/btc-signer";
import { ByowError, type Profile } from "../protocol.js";
import { checkSignInText, expectedOrigin } from "../signin.js";
import { BITCOIN_CHAINS, fromHex, parseAddress, sameBytes, toHex, type ParsedAddress } from "./address.js";
import { ecdsaValid, hash160, schnorrValid, segwitHash, taprootHash, verifyMessage as verifyFor } from "./bip322.js";
import {
  BITCOIN_ACCOUNT_NAME,
  BITCOIN_CONNECT,
  BITCOIN_FAMILY,
  BITCOIN_SEND,
  BITCOIN_SIGN_MESSAGE,
  bitcoin,
  outline,
  parseConnectResult,
  parsePsbtResult,
  parseSendResult,
  parseSignatureResult,
  readPsbt,
  validateMessageParams,
  validatePsbtParams,
  validateSendParams,
  type Recipient,
} from "./profile.js";

// ---------------------------------------------------------------------------------------------
// Messages and sign-in

/** Did the holder of this address sign this message (BIP-322)? One-key addresses only: for a multisig the answer is no, with the reason. */
export function verifyMessage(address: string, message: string, signature: string, o: { chain: string }): { ok: true } | { ok: false; reason: string } {
  const a = parseAddress(address, o.chain);
  return a ? verifyFor(a, message, signature) : { ok: false, reason: "not an address on this network" };
}

export type SignInCheck = { ok: true; address: string; /** Unix seconds. */ iat: number } | { ok: false; reason: string };

export interface SignInExpectation {
  /** The origin YOU serve, or a list of them. Never read it from the request. */
  origin: string | readonly string[];
  chain: string;
  /** The nonce YOU issued. Single use: delete it before you call this. */
  challenge: string;
  now?: number;
  /** Default 600 seconds. */
  maxAgeSeconds?: number;
}

/** Is this a sign-in proof ({ message, signature }) for THIS site and THIS nonce, by the address it names? An `ok` is a proven address. */
export function verifySignIn(proof: unknown, want: SignInExpectation): SignInCheck {
  const no = (reason: string): SignInCheck => ({ ok: false, reason });
  const p = (typeof proof === "object" && proof !== null ? proof : {}) as { message?: unknown; signature?: unknown };
  if (typeof p.message !== "string" || typeof p.signature !== "string") return no("not a proof: it must be { message, signature }");
  const a = parseAddress(p.message.split("\n", 2)[1], want.chain);
  if (!a) return no("the sign-in text names no address on this network");
  const text = checkSignInText(p.message, {
    origin: want.origin,
    blockchain: BITCOIN_ACCOUNT_NAME,
    address: a.address,
    reference: want.chain.slice(BITCOIN_FAMILY.length + 1),
    challenge: want.challenge,
    ...(want.now === undefined ? {} : { now: want.now }),
    ...(want.maxAgeSeconds === undefined ? {} : { maxAgeSeconds: want.maxAgeSeconds }),
  });
  if (!text.ok) return no(text.reason);
  const signed = verifyFor(a, p.message, p.signature);
  return signed.ok ? { ok: true, address: a.address, iat: text.iat } : no(signed.reason);
}

/** Is this the key behind this address? For taproot, the plain case (BIP-86). */
export function keyMatches(a: ParsedAddress, publicKey: string, chain: string): boolean {
  const key = fromHex(publicKey);
  if (!key) return false;
  if ("hash" in a.lock) return a.lock.type === "sh" ? sameBytes(hash160(Uint8Array.of(0, 20, ...hash160(key))), a.lock.hash) : sameBytes(hash160(key), a.lock.hash);
  try {
    return p2tr(key.subarray(1), undefined, BITCOIN_CHAINS[chain]!.network).address === a.address;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Transactions

export type TxCheck = { ok: true; txid: string } | { ok: false; reason: string };

const readRaw = (hex: string): Transaction | null => {
  try {
    return Transaction.fromRaw(fromHex(hex) ?? new Uint8Array(), { allowUnknownInputs: true, allowUnknownOutputs: true, allowUnknownVersion: true, disableScriptCheck: true });
  } catch {
    return null;
  }
};

/**
 * Does this signed transaction pay every recipient exactly what was asked? What else it holds is the wallet's: its own change.
 * Whether the coins behind it exist and the signatures hold is the network's to say.
 */
export function checkSignedTransfer(recipients: readonly Recipient[], tx: string, o: { chain: string }): TxCheck {
  const no = (reason: string): TxCheck => ({ ok: false, reason });
  const t = readRaw(tx);
  if (!t) return no("tx is not a transaction");
  if (!t.isFinal) return no("the transaction is not signed");
  const outputs = Array.from({ length: t.outputsLength }, (_, i) => t.getOutput(i));
  for (const r of recipients) {
    const script = parseAddress(r.address, o.chain)?.script;
    // Each output answers for one recipient: paying the same address twice takes two.
    const i = outputs.findIndex((out) => script && out.script && sameBytes(out.script, script) && out.amount === BigInt(r.amount));
    if (i < 0) return no(`it does not pay ${r.amount} satoshis to ${r.address}`);
    outputs.splice(i, 1);
  }
  return { ok: true, txid: t.id };
}

/**
 * Did the wallet sign what the site asked for? The transaction must be the same in every part but its signatures, and every input
 * that is `account`'s must now be signed by it. Other people's inputs are not judged.
 */
export function checkSignedPsbt(requested: string, answer: { psbt: string; tx?: string; txid?: string }, o: { chain: string; account: string }): { ok: true } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  const asked = readPsbt(requested);
  const signed = readPsbt(answer.psbt);
  const a = parseAddress(o.account, o.chain);
  if (!asked) throw new TypeError("the requested PSBT is not one");
  if (!signed) return no("psbt is not a PSBT");
  if (!a) return no("not an address on this network");
  const want = outline(asked.unsignedTx);
  if (outline(signed.unsignedTx) !== want) return no("the wallet changed the transaction");

  // The coins being spent are the ones the site described: what the wallet says about them proves nothing.
  const coins = Array.from({ length: asked.inputsLength }, (_, i) => spent(asked, i));
  let mine = 0;
  for (let i = 0; i < coins.length; i++) {
    if (!coins[i] || !sameBytes(coins[i]!.script, a.script)) continue;
    mine++;
    if (!inputSigned(signed, i, a, coins)) return no(`input ${i} is not signed by this account`);
  }
  if (mine === 0) return no("none of the inputs is this account's");
  if (answer.tx !== undefined) {
    const t = readRaw(answer.tx);
    if (!t || outline(fromHex(answer.tx)!) !== want) return no("the finished transaction is not the one that was asked for");
    if (!t.isFinal) return no("the finished transaction is not signed");
    if (t.id !== answer.txid) return no("the txid returned is not the id of the transaction");
  }
  return { ok: true };
}

/** The coin an input spends, as the PSBT describes it. */
export function spent(tx: Transaction, index: number): { script: Uint8Array; amount: bigint } | null {
  const i = tx.getInput(index);
  if (i.witnessUtxo) return { script: i.witnessUtxo.script, amount: i.witnessUtxo.amount };
  const out = i.nonWitnessUtxo?.outputs[i.index ?? 0];
  return out?.script && out.amount !== undefined ? { script: out.script, amount: out.amount } : null;
}

function inputSigned(tx: Transaction, index: number, a: ParsedAddress, coins: ({ script: Uint8Array; amount: bigint } | null)[]): boolean {
  const input = tx.getInput(index);
  const coin = coins[index]!;
  const witness = input.finalScriptWitness;
  if (a.lock.type === "tr" && "pubkey" in a.lock) {
    const signature = input.tapKeySig ?? (witness?.length === 1 ? witness[0] : undefined);
    if (!signature || coins.some((c) => !c)) return false; // a taproot signature covers every coin
    const sighash = signature.length === 65 ? signature[64]! : 0;
    if (signature.length === 65 ? sighash !== 1 : signature.length !== 64) return false;
    return schnorrValid(signature.subarray(0, 64), taprootHash(tx, index, coins.map((c) => c!.script), sighash, coins.map((c) => c!.amount)), a.lock.pubkey);
  }
  if (a.lock.type !== "wpkh" && a.lock.type !== "sh") return false;
  const pairs: [Uint8Array, Uint8Array][] = witness?.length === 2 ? [[witness[1]!, witness[0]!]] : (input.partialSig ?? []).map(([k, s]) => [k, s]);
  return pairs.some(([key, signature]) => keyHashes(a, key) && ecdsaValid(signature, segwitHash(tx, index, hash160(key), coin.amount), key));
}
const keyHashes = (a: ParsedAddress, key: Uint8Array): boolean => key.length === 33 && "hash" in a.lock && sameBytes(a.lock.type === "sh" ? hash160(Uint8Array.of(0, 20, ...hash160(key))) : hash160(key), a.lock.hash);

// ---------------------------------------------------------------------------------------------
// Payments, on the chain

export interface PaymentExpectation {
  chain: string;
  /** An address you gave to this invoice and to no other: on Bitcoin that is what ties a payment to it. */
  address: string;
  /** Satoshis. */
  amount: bigint;
  /** Blocks that must include it, its own counted. Default 1. 0 accepts a payment nobody has mined yet, which can still be taken back. */
  confirmations?: number;
  /** An Esplora API for this network: https://mempool.space/api, https://blockstream.info/api, or your own. */
  api: string;
}
export type PaymentCheck = { ok: true; txid: string; confirmations: number } | { ok: false; reason: string; /** True when the answer may still change: ask again later. */ pending: boolean };

/** Has this transaction paid this invoice? The chain is the only thing believed. Throws when the api cannot be asked. */
export async function checkPayment(txid: string, want: PaymentExpectation): Promise<PaymentCheck> {
  const no = (reason: string, pending = false): PaymentCheck => ({ ok: false, reason, pending });
  if (!/^[0-9a-fA-F]{64}$/.test(txid)) return no("not a transaction id");
  const a = parseAddress(want.address, want.chain);
  if (!a || typeof want.amount !== "bigint" || want.amount <= 0n) throw new TypeError("checkPayment needs an address on this network and a positive bigint amount");
  const get = async (path: string): Promise<Response> => {
    const r = await fetch(want.api.replace(/\/$/, "") + path, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok && r.status !== 404) throw new Error(`the api did not answer (${r.status})`);
    return r;
  };
  const r = await get(`/tx/${txid.toLowerCase()}`);
  if (r.status === 404) return no("the network does not know it yet", true);
  const tx = (await r.json()) as { txid?: string; vout?: { scriptpubkey?: string; value?: number }[]; status?: { confirmed?: boolean; block_height?: number } };
  if (tx.txid !== txid.toLowerCase()) throw new Error("the api answered about another transaction");
  const paid = (tx.vout ?? []).some((o) => o.scriptpubkey === toHex(a.script) && BigInt(o.value ?? 0) === want.amount);
  if (!paid) return no("it does not pay exactly this amount to this address");
  const needed = want.confirmations ?? 1;
  let confirmations = 0;
  if (tx.status?.confirmed && typeof tx.status.block_height === "number") confirmations = Math.max(1, Number(await (await get("/blocks/tip/height")).text()) - tx.status.block_height + 1);
  return confirmations >= needed ? { ok: true, txid: tx.txid, confirmations } : no(`${confirmations} of ${needed} confirmations`, true);
}

// ---------------------------------------------------------------------------------------------
// The checking profile

export interface BitcoinVerifiedOptions {
  /** The origin(s) a proof must name. Default: this page's. A server has to say. */
  origin?: string | readonly string[];
  maxAgeSeconds?: number;
}

/** Register this instead of `bitcoin`, and the SDK verifies each answer before your code sees it. On a server, pass it to `verifyAccount`. */
export function bitcoinVerified(opts: BitcoinVerifiedOptions = {}): Profile {
  const fail = (why: string): never => {
    throw new ByowError("invalid_response", `wallet answer failed verification: ${why}`);
  };
  return {
    ...bitcoin,
    verifies: true,
    parseResult(method, result, params) {
      const chain = String(params.chain);
      if (method === BITCOIN_CONNECT) {
        const r = parseConnectResult(result, params);
        if (r.publicKey !== undefined && !keyMatches(parseAddress(r.address, chain)!, r.publicKey, chain)) return fail("the public key is not this address's");
        // A proof nobody asked for is bound to no nonce of ours: drop it rather than hand on something unverified.
        if (params.challenge === undefined || r.proof === undefined) return { address: r.address, ...(r.publicKey === undefined ? {} : { publicKey: r.publicKey }) };
        const check = verifySignIn(r.proof, { origin: expectedOrigin(opts.origin), chain, challenge: String(params.challenge), ...(opts.maxAgeSeconds === undefined ? {} : { maxAgeSeconds: opts.maxAgeSeconds }) });
        if (!check.ok) return fail(check.reason);
        return check.address === r.address ? r : fail("the proof is for a different address than the one returned");
      }
      if (method === BITCOIN_SIGN_MESSAGE) {
        const r = parseSignatureResult(result, params);
        const asked = validateMessageParams(params);
        if (asked.account && asked.account !== r.address) return fail("signed by a different address");
        const check = verifyMessage(r.address, asked.message, r.signature, { chain });
        return check.ok ? r : fail(check.reason);
      }
      if (method === BITCOIN_SEND) {
        const r = parseSendResult(result);
        if (r.tx === undefined) return { ...r, verified: false };
        const check = checkSignedTransfer(validateSendParams(params).recipients, r.tx, { chain });
        if (!check.ok) return fail(check.reason);
        return check.txid === r.txid ? { ...r, verified: true } : fail("the txid returned is not the id of the transaction");
      }
      const r = parsePsbtResult(result);
      const asked = validatePsbtParams(params);
      if (!asked.account) {
        // Nobody said whose signature was wanted, so there is only one thing to check: that it is still the same transaction.
        const same = readPsbt(r.psbt);
        if (!same || outline(same.unsignedTx) !== outline(readPsbt(asked.psbt)!.unsignedTx)) return fail("the wallet changed the transaction");
        if (r.tx !== undefined && (outline(fromHex(r.tx)!) !== outline(same.unsignedTx) || readRaw(r.tx)?.id !== r.txid)) return fail("the finished transaction is not the one that was asked for");
        return r;
      }
      const check = checkSignedPsbt(asked.psbt, r, { chain, account: asked.account });
      return check.ok ? r : fail(check.reason);
    },
  };
}
