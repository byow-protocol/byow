// Verification on Stellar: what lets a site accept a wallet it has never heard of. Runs on a server or in the page, with no node
// to ask: an account's address is its public key. An account can also give other keys the right to sign for it, or take its own
// key's right away, and only the ledger knows: `account` is how a site that cares finds out.

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { fromBase64 } from "../base64.js";
import { ByowError, type Profile } from "../protocol.js";
import { NOT_OWN_KEY, checkSignInText, expectation, type SignInOptions } from "../signin.js";
import {
  STELLAR_ACCOUNT_NAME,
  STELLAR_CHAINS,
  STELLAR_CONNECT,
  STELLAR_FAMILY,
  STELLAR_SIGN,
  envelopeOf,
  parseConnectResult,
  parseSignResult,
  parseSignatureResult,
  stellar,
  toStroops,
  validateMessageParams,
  validateSignParams,
} from "./profile.js";
import { horizon } from "./horizon.js";
import { accountKey, isAccount, plainAccount } from "./strkey.js";
import { addedSignatures, readTransaction, splitEnvelope, transactionHash, type Envelope, type Signature, type Transaction } from "./xdr.js";

export { horizon, type Horizon } from "./horizon.js";

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** What SEP-53 signs: a fixed prefix and the message, hashed. */
export function hashMessage(message: string | Uint8Array): Uint8Array {
  const bytes = typeof message === "string" ? utf8(message) : message;
  return sha256(Uint8Array.of(...utf8("Stellar Signed Message:\n"), ...bytes));
}

/** Did this account's key sign this 32-byte hash? As strict as the network is. */
export function verifySignature(address: string, hash: Uint8Array, signature: string | Uint8Array): boolean {
  const key = accountKey(address);
  const sig = typeof signature === "string" ? fromBase64(signature) : signature;
  if (!key || sig?.length !== 64) return false;
  try {
    if (!ed25519.verify(sig, hash, key, { zip215: false })) return false;
    // Two equations are both called ed25519, and the network uses the stricter: R has to be exactly sB - kA. The key's owner can make a
    // signature that passes only the other, and a payment signed with it would never go through.
    const { BASE, Fn, fromBytes } = { BASE: ed25519.Point.BASE, Fn: ed25519.Point.Fn, fromBytes: (b: Uint8Array) => ed25519.Point.fromBytes(b) };
    const k = leNumber(sha512(Uint8Array.of(...sig.subarray(0, 32), ...key, ...hash))) % Fn.ORDER;
    const r = BASE.multiplyUnsafe(leNumber(sig.subarray(32))).subtract(fromBytes(key).multiplyUnsafe(k));
    return r.toBytes().every((x, i) => x === sig[i]);
  } catch {
    return false;
  }
}
const leNumber = (b: Uint8Array): bigint => b.reduceRight((n, x) => (n << 8n) | BigInt(x), 0n);

// ---------------------------------------------------------------------------------------------
// Who may sign for an account

/** What the ledger says about an account, as Horizon returns it from GET /accounts/{id}. */
export interface LedgerAccount {
  account_id: string;
  signers: { key: string; weight: number }[];
  thresholds: { med_threshold: number };
}

/**
 * May this key act for this account by itself? It can when its weight reaches what a payment needs. Pass `null` for an account
 * the ledger answered does not exist (404): only its own key speaks for it. Never pass null because a lookup failed.
 */
export function keyMayActForAccount(address: string, signer: string, account: LedgerAccount | null): boolean {
  if (account === null) return signer === address;
  if (account.account_id !== address) return false;
  const weight = account.signers.find((s) => s.key === signer)?.weight ?? 0;
  return weight >= Math.max(1, account.thresholds.med_threshold);
}

// ---------------------------------------------------------------------------------------------
// Sign-in

export type SignInCheck =
  | { ok: true; address: string; /** The key that signed: the address itself, unless you set allowOtherKeys. */ signer: string; /** Unix seconds. */ iat: number; /** Where the answer went, when the sign-in came by link. */ link?: string }
  | { ok: false; reason: string };

export interface SignInExpectation {
  /** The origin YOU serve, or a list of them. Never read it from the request. */
  origin: string | readonly string[];
  /** Where YOUR links send their answers: your return page's URL, your mailbox's URL. Absent: you take no sign-ins by link (SPEC 8.6). */
  links?: readonly string[];
  chain: string;
  /** The nonce YOU issued. Single use: delete it before you call this. */
  challenge: string;
  now?: number;
  /** Default 600 seconds. */
  maxAgeSeconds?: number;
  /**
   * Accept a proof by a key that is not the account's own. Set it ONLY if you then ask the ledger, with `keyMayActForAccount`,
   * whether that key may act for that account. Without the lookup anyone can sign in as anyone. Default false.
   */
  allowOtherKeys?: boolean;
}

/** Is this a sign-in proof ({ message, signature }) for THIS site and THIS nonce, by the account it names? An `ok` is a proven address. */
export function verifySignIn(proof: unknown, want: SignInExpectation): SignInCheck {
  const no = (reason: string): SignInCheck => ({ ok: false, reason });
  const p = (typeof proof === "object" && proof !== null ? proof : {}) as { message?: unknown; signature?: unknown; signer?: unknown };
  if (typeof p.message !== "string" || typeof p.signature !== "string") return no("not a proof: it must be { message, signature }");
  const address = p.message.split("\n", 2)[1];
  if (!isAccount(address)) return no("the sign-in text names no Stellar account");
  const text = checkSignInText(p.message, {
    origin: want.origin,
    ...(want.links ? { links: want.links } : {}),
    blockchain: STELLAR_ACCOUNT_NAME,
    address,
    reference: want.chain.slice(STELLAR_FAMILY.length + 1),
    challenge: want.challenge,
    ...(want.now === undefined ? {} : { now: want.now }),
    ...(want.maxAgeSeconds === undefined ? {} : { maxAgeSeconds: want.maxAgeSeconds }),
  });
  if (!text.ok) return no(text.reason);
  const signer = p.signer ?? address;
  if (signer !== address && want.allowOtherKeys !== true) return no(NOT_OWN_KEY);
  return verifySignature(String(signer), hashMessage(p.message), p.signature) ? { ok: true, address, signer: String(signer), iat: text.iat, ...(text.link ? { link: text.link } : {}) } : no("signature does not verify");
}

// ---------------------------------------------------------------------------------------------
// Signed transactions

export type TxCheck = { ok: true; hash: string } | { ok: false; reason: string };

const passphraseOf = (chain: string): string => {
  const c = STELLAR_CHAINS[chain];
  if (!c) throw new TypeError(`${chain} is not a Stellar chain`);
  return c.passphrase;
};
/** The signatures that are by this account's key, over this hash. */
const by = (address: string, hash: Uint8Array, signatures: Signature[]): Signature[] => {
  const key = accountKey(address);
  return key ? signatures.filter((s) => s.hint.every((x, i) => x === key[28 + i]) && verifySignature(address, hash, s.signature)) : [];
};

/**
 * Did the wallet sign what the site asked for? The transaction must be the same bytes, every signature that was there must still
 * be there, and everything added must be a signature by `signer` (an account's own key: its address) for this network.
 */
export function checkSignedTx(requestedXdr: string, signedXdr: string, o: { chain: string; signer: string }): TxCheck {
  const no = (reason: string): TxCheck => ({ ok: false, reason });
  const asked = envelopeOf(requestedXdr);
  const signed = fromBase64(signedXdr);
  if (!signed) return no("xdr is not base64");
  const added = addedSignatures(asked, signed);
  if (typeof added === "string") return no(added);
  const hash = transactionHash(asked.signed, passphraseOf(o.chain));
  if (by(o.signer, hash, added).length !== added.length) return no("an added signature is not by this account, for this transaction on this network");
  return { ok: true, hash: toHex(hash) };
}

export interface PaymentExpectation {
  chain: string;
  /** The account the user signed in with. */
  account: string;
  destination: string;
  /** As people write it: "12.5". */
  amount: string;
  /** A token. Absent means XLM. */
  asset?: { code: string; issuer: string };
  /** The memo that ties it to your invoice: text, or a number as a bigint. Absent means it must have none. */
  memo?: string | bigint;
  /** Unix ms. Default Date.now(). */
  now?: number;
}

/**
 * Is this signed transaction exactly the payment you invoiced, by the logged-in account, and still good? Then submit it yourself
 * and believe the ledger. It must be one payment and nothing else, with a time limit, so that "never paid" becomes certain.
 */
export function checkSignedPayment(signedXdr: string, want: PaymentExpectation): (TxCheck & { ok: true; /** Unix seconds after which it can no longer be paid. */ maxTime: number }) | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!isAccount(want.account)) throw new TypeError("checkSignedPayment needs the account that signed in");
  const bytes = fromBase64(signedXdr);
  let envelope: Envelope;
  let tx: Transaction;
  try {
    envelope = splitEnvelope(bytes ?? new Uint8Array());
    tx = readTransaction(envelope);
  } catch (e) {
    return no((e as Error).message);
  }
  if (plainAccount(tx.source) !== want.account || tx.feeSource !== undefined) return no("not from the account that signed in");
  const [op, ...more] = tx.operations;
  if (op?.type !== "payment" || more.length) return no("not a single payment");
  if (op.source !== undefined && plainAccount(op.source) !== want.account) return no("not from the account that signed in");
  if (op.destination !== want.destination) return no("wrong destination");
  const asset = want.asset ?? "native";
  if (asset === "native" ? op.asset !== "native" : op.asset === "native" || op.asset.code !== asset.code || op.asset.issuer !== asset.issuer) return no("wrong asset");
  if (op.amount !== toStroops(want.amount)) return no("wrong amount");
  const { memo } = tx;
  // Bytes against bytes: decoding first would let two different memos look alike.
  const same = want.memo === undefined ? memo.type === "none" : typeof want.memo === "bigint" ? memo.type === "id" && memo.value === want.memo : memo.type === "text" && toHex(memo.value) === toHex(utf8(want.memo));
  if (!same) return no("wrong memo");
  const now = BigInt(Math.floor((want.now ?? Date.now()) / 1000));
  if (!tx.maxTime) return no("no time limit");
  if (tx.maxTime <= now) return no("its time limit has passed");
  const hash = transactionHash(envelope.signed, passphraseOf(want.chain));
  if (envelope.signatures.length === 0 || by(want.account, hash, envelope.signatures).length !== envelope.signatures.length) return no("not signed by the account that signed in, for this network");
  return { ok: true, hash: toHex(hash), maxTime: Number(tx.maxTime) };
}

// ---------------------------------------------------------------------------------------------
// Payments, on the ledger

export type PaymentCheck =
  | { ok: true; hash: string; ledger: number }
  | { ok: false; reason: string; /** True when the answer may still change: ask again in a few seconds. */ pending: boolean };

/**
 * Has this transaction paid this invoice? The ledger is the only thing believed: the hash is just where to look. `horizon` is a Horizon
 * server; by default the Stellar Development Foundation's. Throws when it cannot be asked. Pass `maxTime` from checkSignedPayment, and
 * a payment that ran out of time is reported as one that will never come.
 */
export async function checkPayment(hash: string, want: Omit<PaymentExpectation, "now"> & { horizon?: string; maxTime?: number }): Promise<PaymentCheck> {
  const no = (reason: string, pending = false): PaymentCheck => ({ ok: false, reason, pending });
  if (!/^[0-9a-fA-F]{64}$/.test(hash)) return no("not a transaction hash");
  const late = want.maxTime !== undefined && Date.now() / 1000 > want.maxTime + 60; // looked at first, and with time for the last ledger to close
  const tx = await horizon(want.horizon).transaction(hash.toLowerCase(), want.chain);
  if (!tx) return late ? no("its time limit has passed, and it was never paid") : no("the ledger does not have it yet", true);
  if (tx.successful !== true) return no("the transaction failed");
  const check = checkSignedPayment(tx.envelope_xdr, { ...want, now: 0 }); // it is in the ledger: its time limit no longer matters
  if (!check.ok) return no(check.reason);
  if (check.hash !== hash.toLowerCase()) throw new Error("the server answered about another transaction");
  return { ok: true, hash: check.hash, ledger: tx.ledger };
}

// ---------------------------------------------------------------------------------------------
// The checking profile

export interface StellarVerifiedOptions extends SignInOptions {
  /**
   * Ask the ledger who may sign for an account: resolve Horizon's GET /accounts/{address}, or null when it answered 404. Throw when
   * the lookup failed. With it, another of the account's signers can sign in, and a key whose right was taken away cannot.
   * Without it, only an account's own key is accepted, and nobody asks whether it still has the right.
   */
  account?: (address: string, chain: string) => Promise<LedgerAccount | null> | LedgerAccount | null;
}

/** Register this instead of `stellar`, and the SDK verifies each answer before your code sees it. On a server, pass it to `verifyAccount`. */
export function stellarVerified(opts: StellarVerifiedOptions = {}): Profile {
  const fail = (why: string): never => {
    throw new ByowError("invalid_response", `wallet answer failed verification: ${why}`);
  };
  /** Only an account's own key speaks for it, unless the ledger can be asked. Then the ledger decides, for its own key too. */
  const mayAct = async (address: string, signer: string, chain: string): Promise<void> => {
    if (opts.account) {
      if (!keyMayActForAccount(address, signer, await opts.account(address, chain))) fail("the ledger does not let this key act for this account");
    } else if (signer !== address) fail(`${NOT_OWN_KEY}: pass { account }`);
  };
  return {
    ...stellar,
    verifies: true,
    async parseResult(method, result, params, via) {
      const chain = String(params.chain);
      if (method === STELLAR_CONNECT) {
        const r = parseConnectResult(result, params);
        // A proof nobody asked for is bound to no nonce of ours: drop it rather than hand on something unverified.
        if (params.challenge === undefined || r.proof === undefined) return { address: r.address };
        const check = verifySignIn(r.proof, { ...expectation(opts, params, via), ...(opts.account ? { allowOtherKeys: true } : {}) });
        if (!check.ok) return fail(check.reason === NOT_OWN_KEY ? `${NOT_OWN_KEY}: pass { account }` : check.reason);
        if (check.address !== r.address) return fail("the proof is for a different account than the one returned");
        await mayAct(check.address, check.signer, chain);
        return { ...r, ...(check.link ? { link: check.link } : {}) };
      }
      if (method === STELLAR_SIGN) {
        const r = parseSignResult(result);
        const asked = validateSignParams(params);
        if (asked.account && asked.account !== r.address) return fail("signed by a different account");
        const check = checkSignedTx(asked.xdr, r.xdr, { chain, signer: r.signer ?? r.address }); // who may sign is the ledger's call, when it is submitted
        if (!check.ok) return fail(check.reason);
        return check.hash === r.hash ? r : fail("the hash returned is not the hash of the signed transaction");
      }
      const r = parseSignatureResult(result);
      const asked = validateMessageParams(params);
      if (asked.account && asked.account !== r.address) return fail("signed by a different account");
      const signer = r.signer ?? r.address;
      if (!verifySignature(signer, hashMessage(asked.message ?? fromBase64(asked.data)!), r.signature)) return fail("signature does not verify");
      await mayAct(r.address, signer, chain); // nothing is submitted anywhere, so nobody else will ask
      return r;
    },
  };
}
