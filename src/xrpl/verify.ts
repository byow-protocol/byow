// Verification. This is what lets a webmaster accept strangers' wallets without reading a line of crypto:
// a wallet's claims are only ever believed after they check out here. Runs on a server, or in the page when
// the site already ships xrpl.js. Optional peer dependency: `xrpl`.

// Everything comes through `xrpl` itself, the one peer dependency: its sub-packages are not ours to import, and a
// strict installer (pnpm, Yarn PnP) does not hoist them.
//
// A transaction is decoded with a codec. The default is xrpl.js's, which knows the XRP Ledger's definitions. For
// Xahau's own transaction types, hand in a codec built with Xahau's definitions (`codec`, here and on
// `xrplVerified`); signature, canonical form and the transaction ID are all checked through it.
import { deriveAddress, hashes, verifyKeypairSignature } from "xrpl";
import { ByowError, type Profile } from "../protocol.js";
import { NOT_OWN_KEY, checkAge, expectation, signedFor, wrongOrigin, type SignInOptions } from "../signin.js";
import { assertCodec, defaultCodec, type Codec, type CodecChoice } from "./codec.js";
import { isShallow } from "./depth.js";
import { ledger, type LedgerSource } from "./ledger.js";
import { CHALLENGE_RE, SIGN_IN_MEMO_TYPE_HEX, WALLET_FILLS, XRPL_CONNECT, XRPL_SIGN, xrpl, type ConnectResult, type SignResult } from "./profile.js";
import { signedTxId } from "./sha512.js";

export { defaultCodec, type Codec, type CodecChoice } from "./codec.js";
export { PUBLIC_LEDGERS, ledger, type Ledger, type LedgerSource } from "./ledger.js";

const TF_FULLY_CANONICAL_SIG = 0x80000000;
const LSF_DISABLE_MASTER = 0x00100000;

type Tx = Record<string, unknown>;

/** Decode a blob and insist it is the canonical serialization, so the hash we compute is the one the ledger uses. */
function decodeCanonical(blob: string, codec: Codec): Tx | string {
  if (typeof blob !== "string" || blob.length > 400_000 || !/^[0-9A-Fa-f]+$/.test(blob) || blob.length % 2 !== 0) return "not hex";
  if (!isShallow(Uint8Array.from({ length: blob.length / 2 }, (_, i) => parseInt(blob.slice(i * 2, i * 2 + 2), 16)))) return "does not decode";
  try {
    const tx = codec.decode(blob) as Tx;
    // A blob with the same fields in another order decodes and verifies but hashes differently.
    return codec.encode(tx).toUpperCase() === blob.toUpperCase() ? tx : "not in canonical form";
  } catch {
    return "does not decode";
  }
}

/**
 * When the site asked for a transaction type xrpl.js has never heard of, whatever then goes wrong is most likely the
 * missing codec, not the wallet: say so. (Under xrpl.js's definitions a Xahau blob may read as another type altogether.)
 */
const typeHint = (requested: Tx, codec: Codec): string => {
  if (codec !== defaultCodec || typeof requested.TransactionType !== "string") return "";
  try {
    codec.encode({ TransactionType: requested.TransactionType });
    return "";
  } catch {
    return ` (${String(requested.TransactionType)} is not a type xrpl.js knows: a Xahau transaction needs a Xahau codec, pass { codec })`;
  }
};

/** Why a transaction blob could not be read, with the one hint that matters when xrpl.js's definitions were the ones used. */
const unreadable = (what: string, why: string, codec: Codec): string =>
  codec === defaultCodec && why === "does not decode"
    ? `${what} does not decode with the XRP Ledger's definitions (a Xahau transaction needs a Xahau codec: pass { codec })`
    : `${what} ${why}`;

/** Does the signature in a decoded transaction verify against its own SigningPubKey? Throws when either is missing. */
function signatureVerifies(tx: Tx, codec: Codec): boolean {
  if (typeof tx.TxnSignature !== "string" || !tx.TxnSignature) throw new Error("Transaction is missing a signature, TxnSignature");
  if (typeof tx.SigningPubKey !== "string" || !tx.SigningPubKey) throw new Error("Transaction is missing a public key, SigningPubKey");
  return verifyKeypairSignature(codec.encodeForSigning(tx), tx.TxnSignature, tx.SigningPubKey);
}

/** The ID the ledger will give this signed blob. xrpl.js's own hasher for its own codec; a custom codec's blob is hashed as it stands. */
const txId = (blob: string, codec: Codec): string => (codec === defaultCodec ? hashes.hashSignedTx(blob) : signedTxId(blob.toUpperCase()));

const sameKeys = (o: object, keys: string[]) => Object.keys(o).length === keys.length && keys.every((k) => k in o);

// ---------------------------------------------------------------------------------------------
// Sign-in

export type SignInCheck =
  | {
      ok: true;
      address: string;
      publicKey: string;
      /**
       * True when the signing key is the account's own master key, which is always so unless you set `allowOtherKeys`. A
       * master key can be disabled: a site guarding anything of value finishes the check on the ledger with
       * `keyMayActForAccount`.
       */
      masterKey: boolean;
      /** When the wallet says it signed, unix seconds. */
      iat: number;
      /** Where the answer went, when the sign-in came by link. */
      link?: string;
    }
  | { ok: false; reason: string };

export interface SignInExpectation {
  /**
   * The origin YOU serve. Never read it from the request. A site served on several origins (an apex and its www) lists them all: a
   * proof for any of its own origins is a proof for this site.
   */
  origin: string | readonly string[];
  /** Where YOUR links send their answers: your return page's URL, your mailbox's URL. Absent: you take no sign-ins by link (SPEC 8.6). */
  links?: readonly string[];
  chain: string;
  /** The nonce YOU issued. Single use: delete it before you call this. */
  challenge: string;
  /** Unix ms. Default Date.now(). */
  now?: number;
  /** How old a proof may be. Default 600 seconds. */
  maxAgeSeconds?: number;
  /**
   * Accept a proof signed by a key that is not the account's own, so that an account that signs with its regular key can
   * sign in. Set it ONLY if you then ask the ledger, with `keyMayActForAccount`, whether that key may act for that account.
   * Without the lookup anyone can sign in as anyone: a stranger's key signs a proof that names your user's address, and
   * that signature is perfectly valid. Default false.
   */
  allowOtherKeys?: boolean;
  /** The definitions to decode with. Default xrpl.js's. The sign-in transaction is plain enough that it is the same under Xahau's. */
  codec?: Codec;
}

/**
 * Is this a sign-in proof for THIS site and THIS nonce, by the account it names? It must be exactly the transaction that
 * can never apply (an empty AccountSet with Sequence 0, Fee "0" and LastLedgerSequence 1), carry the statement, verify
 * against the key it names, and that key must be the account's own. An `ok` is a proven address. (An account that signs
 * with a regular key needs the ledger to vouch for it: see `allowOtherKeys`.)
 */
export function verifySignIn(proof: string, want: SignInExpectation): SignInCheck {
  const no = (reason: string): SignInCheck => ({ ok: false, reason });
  const codec = want.codec === undefined ? defaultCodec : assertCodec(want.codec);
  // A server whose nonce has gone missing (expired, never stored) must not end up comparing undefined with undefined.
  if (typeof want.challenge !== "string" || !CHALLENGE_RE.test(want.challenge)) return no("there is no valid challenge to check it against");
  const tx = decodeCanonical(proof, codec);
  if (typeof tx === "string") return no(`proof ${tx}`);

  // The template, exactly. Anything more or less is not a sign-in: it might be a transaction that does something.
  const keys = ["TransactionType", "Account", "Sequence", "Fee", "LastLedgerSequence", "SigningPubKey", "TxnSignature", "Memos"];
  const flags = tx.Flags;
  if (flags !== undefined && flags !== 0 && flags !== TF_FULLY_CANONICAL_SIG) return no("unexpected Flags");
  if (!sameKeys(tx, flags === undefined ? keys : [...keys, "Flags"])) return no("not the sign-in transaction (unexpected fields)");
  if (tx.TransactionType !== "AccountSet" || tx.Sequence !== 0 || tx.Fee !== "0" || tx.LastLedgerSequence !== 1) return no("not the sign-in transaction (it is not locked)");
  if (typeof tx.Account !== "string" || typeof tx.SigningPubKey !== "string" || !tx.SigningPubKey) return no("no signing key");

  const memos = tx.Memos;
  if (!Array.isArray(memos) || memos.length !== 1) return no("expected exactly one memo");
  const memo = (memos[0] as { Memo?: Tx })?.Memo;
  if (!memo || !sameKeys(memo, ["MemoType", "MemoData"]) || memo.MemoType !== SIGN_IN_MEMO_TYPE_HEX || typeof memo.MemoData !== "string") return no("not a sign-in memo");
  let s: Tx;
  try {
    const bytes = Uint8Array.from((memo.MemoData.match(/../g) ?? []).map((h) => parseInt(h, 16)));
    s = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Tx;
  } catch {
    return no("statement does not parse");
  }
  if (typeof s !== "object" || s === null || Array.isArray(s)) return no("statement is not an object");
  const who = signedFor(s.link ?? s.origin, want);
  if ("reason" in who) return no(who.reason);
  if (who.origin !== s.origin || (s.link === undefined) !== (who.link === undefined)) return no(wrongOrigin(s.origin, want.origin));
  if (s.chain !== want.chain) return no("signed for a different chain");
  if (s.challenge !== want.challenge) return no("signed for a different challenge");
  const iat = s.iat;
  if (typeof iat !== "number" || !Number.isSafeInteger(iat)) return no("statement has no time");
  const age = checkAge(iat, want);
  if (age) return no(age);

  try {
    if (!signatureVerifies(tx, codec)) return no("signature does not verify");
    const masterKey = deriveAddress(tx.SigningPubKey) === tx.Account;
    if (!masterKey && want.allowOtherKeys !== true) {
      return no(NOT_OWN_KEY);
    }
    return { ok: true, address: tx.Account, publicKey: tx.SigningPubKey.toUpperCase(), masterKey, iat, ...(who.link ? { link: who.link } : {}) };
  } catch {
    return no("signature check failed");
  }
}

/** The parts of a ledger AccountRoot (`account_info` → `account_data`) that say which keys may act for it. */
export interface AccountRoot {
  Account: string;
  Flags?: number;
  RegularKey?: string;
}

/**
 * The ledger half of a sign-in check: may this key act for this account right now? Pass the account's
 * AccountRoot (`account_info` → `account_data`) from a validated ledger.
 */
export function keyMayActFor(accountRoot: AccountRoot, publicKey: string): boolean {
  let signer: string;
  try {
    signer = deriveAddress(publicKey);
  } catch {
    return false;
  }
  if (signer === accountRoot.Account) return (Number(accountRoot.Flags ?? 0) & LSF_DISABLE_MASTER) === 0;
  return typeof accountRoot.RegularKey === "string" && signer === accountRoot.RegularKey;
}

/**
 * The same question for a sign-in, including an account the ledger has never seen. Pass the address the proof
 * named, its key, and the account's AccountRoot from a validated ledger, or `null` when the ledger answered that
 * the account does not exist (`actNotFound`). An account that does not exist has no regular key and no disabled
 * master, so only its master key can speak for it: a brand-new wallet signs in before it is funded. Never pass
 * `null` because a lookup failed or timed out; that is not an answer.
 */
export function keyMayActForAccount(address: string, publicKey: string, accountRoot: AccountRoot | null): boolean {
  if (accountRoot === null) {
    try {
      return deriveAddress(publicKey) === address;
    } catch {
      return false;
    }
  }
  return accountRoot.Account === address && keyMayActFor(accountRoot, publicKey);
}

// ---------------------------------------------------------------------------------------------
// Signed transactions

export type TxCheck = { ok: true; hash: string; tx: Tx; lastLedgerSequence: number } | { ok: false; reason: string };

const flagBits = (v: unknown): number => ((Number(v ?? 0) >>> 0) & ~TF_FULLY_CANONICAL_SIG) >>> 0;

/**
 * Did the wallet sign what the site asked for? Every field the site sent must be in the signed transaction
 * unchanged, nothing may be added beyond what a wallet fills (WALLET_FILLS), and the signature must verify.
 * Whether the signing key may act for the account is the ledger's call: a transaction signed with the wrong
 * key simply fails there.
 */
export function checkSignedTx(asked: Tx, txBlob: string, opts: { account?: string; codec?: Codec } = {}): TxCheck {
  // A field left undefined was never sent: JSON has no undefined, so the wallet saw a request without it.
  const requested: Tx = Object.fromEntries(Object.entries(asked).filter(([, v]) => v !== undefined));
  const codec = opts.codec === undefined ? defaultCodec : assertCodec(opts.codec);
  const no = (reason: string): TxCheck => ({ ok: false, reason: reason + typeHint(requested, codec) });
  const tx = decodeCanonical(txBlob, codec);
  if (typeof tx === "string") return { ok: false, reason: unreadable("tx_blob", tx, codec) };
  if ("Signers" in tx) return no("multi-signed transactions are not supported by this check");
  try {
    if (!signatureVerifies(tx, codec)) return no("signature does not verify");
  } catch {
    return no("signature check failed");
  }
  if (opts.account !== undefined && tx.Account !== opts.account) return no("signed for a different account");

  // Flags: absent means 0, and the canonical-signature bit means nothing since 2020. Everything else must match.
  if (flagBits(tx.Flags) !== flagBits(requested.Flags)) return no("the wallet changed Flags");
  for (const k of Object.keys(tx)) {
    if (k === "Flags" || k in requested) continue;
    if (!WALLET_FILLS.includes(k)) return no(`the wallet added ${k}`);
  }
  const merged: Tx = { ...tx };
  for (const [k, v] of Object.entries(requested)) {
    if (k === "Flags") continue;
    if (!(k in tx)) return no(`the wallet dropped ${k}`);
    merged[k] = v;
  }
  try {
    // Compared in serialized form, so an amount of "1.0" and one of "1" are the same value, and nothing else is.
    if (codec.encode(merged).toUpperCase() !== txBlob.toUpperCase()) {
      const changed = Object.keys(requested).find((k) => k !== "Flags" && JSON.stringify(requested[k]) !== JSON.stringify(tx[k]));
      // Under xrpl.js's definitions a Xahau blob can read as another type altogether (number 47): say where to look.
      return no(`the wallet changed ${changed ?? "a field"}`);
    }
  } catch {
    return no("the requested transaction does not encode");
  }
  if (typeof tx.LastLedgerSequence !== "number") return no("no LastLedgerSequence");
  return { ok: true, hash: txId(txBlob, codec), tx, lastLedgerSequence: tx.LastLedgerSequence };
}

export interface PaymentExpectation {
  /** The account the user logged in with. The payment must come from it. */
  account: string;
  destination: string;
  /** Drops as a string, or an issued amount. */
  amount: string | { currency: string; issuer: string; value: string };
  destinationTag?: number;
  sourceTag?: number;
  /** 32 bytes of hex: the other way to bind a payment to an invoice (SPEC 14). */
  invoiceId?: string;
  maxFeeDrops?: bigint;
  /** Fields you asked for that the invoice does not name, such as "Memos". Anything else that is there is refused. */
  extraFields?: readonly string[];
  /** The definitions to decode with. Default xrpl.js's, which read every Payment, Xahau's included. */
  codec?: Codec;
}

const normCur = (c: string) => (/^[0-9A-Fa-f]{40}$/.test(c) ? c.toUpperCase() : c); // hex codes are case-insensitive; 3-char codes are not
const norm = (v: string) => (v.includes(".") ? v.replace(/0+$/, "").replace(/\.$/, "") : v).replace(/^0+(?=\d)/, "");

/**
 * Before you count a blob a wallet handed you as payment: is it a validly signed payment from the logged-in
 * account for exactly what you invoiced? A wallet that lies about what it signed fails here, not in production.
 * Use this when the invoice lives on your server; `checkSignedTx` when you still hold the request you sent.
 */
export function checkSignedPayment(txBlob: string, want: PaymentExpectation): TxCheck {
  const no = (reason: string): TxCheck => ({ ok: false, reason });
  const codec = want.codec === undefined ? defaultCodec : assertCodec(want.codec);
  const tx = decodeCanonical(txBlob, codec);
  if (typeof tx === "string") return no(unreadable("tx_blob", tx, codec));
  try {
    if (!signatureVerifies(tx, codec)) return no("signature does not verify");
  } catch {
    return no("signature check failed");
  }
  if (tx.TransactionType !== "Payment") return no("not a Payment");
  if (tx.Account !== want.account) return no("Account is not the logged-in account");
  if (tx.Destination !== want.destination) return no("wrong Destination");
  if (want.destinationTag !== undefined && tx.DestinationTag !== want.destinationTag) return no("wrong DestinationTag");
  if (want.sourceTag !== undefined && tx.SourceTag !== want.sourceTag) return no("wrong SourceTag");
  if (want.invoiceId !== undefined && (typeof tx.InvoiceID !== "string" || tx.InvoiceID.toUpperCase() !== want.invoiceId.toUpperCase())) return no("wrong InvoiceID");
  for (const k of ["Paths", "SendMax", "DeliverMin"]) if (k in tx) return no(`${k} is present (partial or cross-currency payment)`);
  // A tag nobody asked for can make it a payment to somebody else at the same address.
  const named = ["TransactionType", "Destination", "Amount", "Flags", ...WALLET_FILLS, ...(want.destinationTag === undefined ? [] : ["DestinationTag"]), ...(want.sourceTag === undefined ? [] : ["SourceTag"]), ...(want.invoiceId === undefined ? [] : ["InvoiceID"]), ...(want.extraFields ?? [])];
  for (const k of Object.keys(tx)) if (!named.includes(k)) return no(`${k} is present, and the invoice does not name it (extraFields is for what you asked for yourself)`);
  if (flagBits(tx.Flags) & 0x00020000) return no("tfPartialPayment is set");
  const amt = tx.Amount;
  if (typeof want.amount === "string") {
    if (amt !== want.amount) return no("wrong Amount");
  } else {
    const a = amt as { currency?: string; issuer?: string; value?: string };
    if (typeof amt !== "object" || !a || normCur(String(a.currency)) !== normCur(want.amount.currency) || a.issuer !== want.amount.issuer || norm(String(a.value)) !== norm(want.amount.value)) {
      return no("wrong Amount");
    }
  }
  if (typeof tx.LastLedgerSequence !== "number") return no("no LastLedgerSequence");
  if (want.maxFeeDrops !== undefined) {
    if (typeof tx.Fee !== "string" || !/^\d{1,17}$/.test(tx.Fee)) return no("no usable Fee");
    if (BigInt(tx.Fee) > want.maxFeeDrops) return no("fee too high");
  }
  return { ok: true, hash: txId(txBlob, codec), tx, lastLedgerSequence: tx.LastLedgerSequence };
}

export type PaymentCheck =
  | { ok: true; hash: string; ledgerIndex: number }
  | { ok: false; reason: string; /** True when the answer may still change: ask again in a few seconds. */ pending: boolean };

/**
 * Has this transaction paid this invoice? The validated ledger is the only thing believed: the hash is just where to look. `rpc` is a
 * server's JSON-RPC URL; by default a public one. Throws when it cannot be asked. Pass `lastLedgerSequence` from checkSignedPayment, and a
 * payment that ran out of time is reported as one that will never come.
 */
export async function checkPayment(hash: string, want: PaymentExpectation & { chain: string; rpc?: LedgerSource; lastLedgerSequence?: number }): Promise<PaymentCheck> {
  const no = (reason: string, pending = false): PaymentCheck => ({ ok: false, reason, pending });
  if (!/^[0-9a-fA-F]{64}$/.test(hash)) return no("not a transaction hash");
  const from = ledger(want.rpc);
  // Asked first: once this ledger is past its last one, a transaction that is then not found never will be.
  const late = want.lastLedgerSequence !== undefined && (await from.validatedIndex(want.chain)) > want.lastLedgerSequence;
  const found = await from.transaction(hash.toUpperCase(), want.chain);
  if (!found?.validated) return late ? no("its last ledger has passed, and it was never paid") : no(found ? "not in a validated ledger yet" : "the ledger does not have it yet", true);
  const check = checkSignedPayment(found.blob, want);
  if (!check.ok) return no(check.reason);
  if (check.hash !== hash.toUpperCase()) throw new Error("the server answered about another transaction");
  const result = (want.codec ?? defaultCodec).decode(found.meta).TransactionResult;
  return result === "tesSUCCESS" ? { ok: true, hash: check.hash, ledgerIndex: found.ledgerIndex } : no(`the transaction failed (${String(result).slice(0, 40)})`);
}

// ---------------------------------------------------------------------------------------------
// The checking profile: the XRPL profile, plus these checks run on every answer in the page.

export interface XrplVerifiedOptions extends SignInOptions {
  /**
   * How Xahau's own transaction types are read (ClaimReward, SetHook, URITokenMint, ...): a codec built with Xahau's
   * definitions, or a function that returns one for a chain id (undefined means xrpl.js's). A site that signs only
   * Payments on Xahau needs none.
   */
  codec?: CodecChoice;
  /**
   * Ask a validated ledger who may act for an account: resolve its AccountRoot (`account_info` → `account_data`), or null when
   * the ledger answered that it does not exist (`actNotFound`). Throw when the lookup failed: that is not an answer. With it, an
   * account that signs with its regular key can sign in, and a disabled master key cannot. Without it, only an account's own
   * key is accepted, and nobody asks whether it has been disabled.
   */
  accountRoot?: (address: string, chain: string) => Promise<AccountRoot | null> | AccountRoot | null;
}

/**
 * Register this instead of `xrpl` and the SDK verifies each answer before your code sees it: a signed
 * transaction must be the one that was asked for, and a sign-in proof must be for this origin and this nonce.
 * `origin` is the origin proofs must name: this page's, unless requests travel through a mailbox on another host.
 * A server that grants a session still verifies the proof itself; a page's word is not evidence to a server.
 *
 * On a server, pass it to `verifyAccount`, with `accountRoot` where the account matters.
 */
export function xrplVerified(opts: XrplVerifiedOptions = {}): Profile {
  const fail = (why: string): never => {
    throw new ByowError("invalid_response", `wallet answer failed verification: ${why}`);
  };
  if (typeof opts.codec !== "function" && opts.codec !== undefined) assertCodec(opts.codec);
  const codecFor = (chain: string): Codec | undefined => {
    const c = typeof opts.codec === "function" ? opts.codec(chain) : opts.codec;
    return c === undefined ? undefined : assertCodec(c);
  };
  return {
    ...xrpl,
    verifies: true,
    parseResult(method, result, params, via) {
      if (method === XRPL_CONNECT) {
        const r = xrpl.parseResult(method, result, params) as ConnectResult;
        // A proof nobody asked for is bound to no nonce of ours: drop it rather than hand on something unverified.
        if (params.challenge === undefined || r.proof === undefined) return { address: r.address, publicKey: r.publicKey };
        const codec = codecFor(String(params.chain));
        const check = verifySignIn(r.proof, {
          ...expectation(opts, params, via),
          ...(opts.accountRoot ? { allowOtherKeys: true } : {}), // the ledger is asked just below
          ...(codec === undefined ? {} : { codec }),
        });
        if (!check.ok) return fail(check.reason === NOT_OWN_KEY ? `${NOT_OWN_KEY}: pass { accountRoot }` : check.reason);
        if (check.address !== r.address || check.publicKey !== r.publicKey) return fail("the proof is for a different account than the one returned");
        const account = { ...r, ...(check.link ? { link: check.link } : {}) };
        if (!opts.accountRoot) return account;
        return Promise.resolve(opts.accountRoot(check.address, String(params.chain))).then((root) =>
          keyMayActForAccount(check.address, check.publicKey, root) ? account : fail("the ledger does not let this key act for this account"),
        );
      }
      if (method === XRPL_SIGN) {
        const r = xrpl.parseResult(method, result, params) as SignResult;
        const account = typeof params.account === "string" ? params.account : undefined;
        const codec = codecFor(String(params.chain));
        const check = checkSignedTx(params.tx_json as Tx, r.tx_blob, { ...(account === undefined ? {} : { account }), ...(codec === undefined ? {} : { codec }) });
        if (!check.ok) return fail(check.reason);
        if (check.hash !== r.hash) return fail("the hash returned is not the hash of the signed transaction");
        return r;
      }
      return xrpl.parseResult(method, result, params);
    },
  };
}
