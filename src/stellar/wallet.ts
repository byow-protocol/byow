// Stellar handlers for the wallet kit. A wallet author supplies a signer (where the key lives), the review screen, and, if the
// wallet submits, a network. The sign-in text, the refusals, the reading of transactions and the checks on what the signer
// returned are done here, once.

import { fromBase64, toBase64 } from "../base64.js";
import { ByowError } from "../protocol.js";
import { assertOwnSignIn, hostOrigin, signInText } from "../signin.js";
import type { HandlerSet } from "../wallet/combine.js";
import { assertWanted, type Handler, type HandlerContext } from "../wallet/core.js";
import { messageRows, withNetwork, type Review, type Row } from "../wallet/review.js";
import {
  STELLAR_ACCOUNT_NAME,
  STELLAR_CHAINS,
  STELLAR_CONNECT,
  STELLAR_FAMILY,
  STELLAR_SIGN,
  STELLAR_SIGN_MESSAGE,
  envelopeOf,
  validateConnectParams,
  validateMessageParams,
  validateSignParams,
  type StellarConnectResult,
  type StellarSignResult,
  type StellarSignatureResult,
} from "./profile.js";
import { accountKey, plainAccount } from "./strkey.js";
import { hashMessage, verifySignature } from "./verify.js";
import { Unreadable, feeOf, readTransaction, transactionHash, withSignatures, type Asset, type Operation, type Transaction } from "./xdr.js";

/** What the 32 bytes are, for a signer that shows or rebuilds them itself (a hardware device). */
export type StellarSigning = { kind: "transaction"; chain: string; /** The whole envelope, base64. */ xdr: string } | { kind: "message"; chain: string; message: Uint8Array };

export interface StellarSigner {
  /** CAIP-2 chains this signer will act on, e.g. ["stellar:testnet"]. */
  chains: string[];
  /** The account on this chain. `signer` when the key this wallet holds is not the account's own but another that may sign for it. */
  getAccount(chain: string): Promise<{ address: string; signer?: string }>;
  /** Sign 32 bytes with the key: 64 bytes of ed25519 signature. The kit made the hash, and checks the answer. */
  sign(hash: Uint8Array, what: StellarSigning): Promise<Uint8Array>;
}

export interface StellarNetwork {
  /** Hand a signed transaction to the network. `accepted` is whether it took it. */
  submit(chain: string, xdr: string): Promise<{ accepted: boolean }>;
}

export interface StellarWalletOptions {
  signer: StellarSigner;
  review: Review;
  /** Leave this out and the wallet only signs: the site submits. */
  network?: StellarNetwork;
  /**
   * Explain a transaction better than the default does, or one it cannot read (a contract call, say: decode `xdr` with Stellar's
   * SDK). `tx` is what this kit could read, or null. Return rows, or undefined to fall back. Throw unsupported_tx to refuse.
   */
  describe?: (xdr: string, chain: string, tx: Transaction | null) => Row[] | undefined;
  /** The operations this wallet signs, for its manifest. Default: the ones describeTx explains. Set it when `describe` explains more. */
  transactions?: "*" | string[];
  /** Refuse a transaction that can cost more than this, in 10^-7 XLM. Default 10,000,000 (1 XLM). */
  maxFee?: bigint;
  /**
   * A SEP-10 login is a transaction, so a site could ask for one that signs the user in somewhere else. By default only a login to
   * the asking site itself is signed, and only when the browser says who is asking: nothing in such a login could say that it came by link. A
   * wallet that lets an app log its user in to an anchor says which here.
   */
  allowLogin?: (domain: string, origin: string | null) => boolean;
  /** Injected for tests. */
  now?: () => number;
}

const unsupported = (why: string): never => {
  throw new ByowError("unsupported_tx", why);
};

// ---------------------------------------------------------------------------------------------
// What the user reads

/** 125000000n -> "12.5" */
export function formatAmount(stroops: bigint): string {
  const digits = stroops.toString().padStart(8, "0");
  const frac = digits.slice(-7).replace(/0+$/, "");
  return BigInt(digits.slice(0, -7)).toLocaleString("en-US") + (frac ? "." + frac : "");
}
const MAX_INT64 = (1n << 63n) - 1n;

/** The operations describeTx explains. */
export const DEFAULT_OPERATIONS: readonly string[] = ["createAccount", "payment", "pathPaymentStrictReceive", "pathPaymentStrictSend", "manageSellOffer", "manageBuyOffer", "createPassiveSellOffer", "changeTrust", "manageData"];

const day = (seconds: bigint): string => (seconds > 8_640_000_000_000n ? "the end of time" : new Date(Number(seconds) * 1000).toISOString().replace(".000Z", " UTC").replace("T", " "));

/**
 * The default review: what every operation does, in words, and everything about the transaction that could surprise. `address` is the
 * account of the person reading. What this cannot read never gets here: it is refused.
 */
export function describeTx(tx: Transaction, chain: string, address: string): Row[] {
  const coin = STELLAR_CHAINS[chain]?.coin ?? "XLM";
  if (tx.operations.length > 20) unsupported("This wallet cannot show a transaction with so many operations.");
  const rows: Row[] = [];
  const row = (label: string, value: string, warn?: string) => void rows.push({ label, value, ...(warn ? { warn } : {}) });
  const money = (label: string, asset: Asset, amount: bigint | null) => {
    const name = asset === "native" ? coin : asset.code;
    const fake = asset !== "native" && asset.code.toUpperCase() === coin ? `A token called ${coin} is not ${coin}` : undefined;
    row(label, amount === null ? name : `${formatAmount(amount)} ${name}`, fake);
    if (asset !== "native") row("Issuer", asset.issuer);
  };

  const one = (op: Operation) => {
    switch (op.type) {
      case "payment":
        row("Action", "Send a payment");
        row("To", op.destination);
        money("Amount", op.asset, op.amount);
        break;
      case "createAccount":
        row("Action", "Open a new account with a payment");
        row("To", op.destination);
        money("Amount", "native", op.startingBalance);
        break;
      case "pathPaymentStrictSend":
        row("Action", "Send a payment that is exchanged on the way");
        row("To", op.destination);
        money("You send", op.sendAsset, op.sendAmount);
        money("They receive at least", op.destAsset, op.destMin);
        break;
      case "pathPaymentStrictReceive":
        row("Action", "Send a payment that is exchanged on the way");
        row("To", op.destination);
        money("You send at most", op.sendAsset, op.sendMax);
        money("They receive", op.destAsset, op.destAmount);
        break;
      case "manageSellOffer":
      case "manageBuyOffer":
      case "createPassiveSellOffer": {
        const id = op.type === "createPassiveSellOffer" ? 0n : op.offerId;
        if (op.amount === 0n) {
          row("Action", `Cancel offer ${id}`);
          break;
        }
        row("Action", id === 0n ? "Place an offer on the exchange" : `Change offer ${id}`);
        money(op.type === "manageBuyOffer" ? "Buy" : "Sell", op.type === "manageBuyOffer" ? op.buying : op.selling, op.amount);
        money("For", op.type === "manageBuyOffer" ? op.selling : op.buying, null);
        const [n, d] = op.price.split("/").map(Number) as [number, number];
        row("Price for one", `${op.price} = ${d ? Number((n / d).toPrecision(8)) : "?"}`);
        break;
      }
      case "changeTrust":
        row("Action", op.limit === 0n ? "Stop holding a token" : "Allow a token in your account");
        money("Token", op.asset, null);
        if (op.limit !== 0n) row("Limit", op.limit === MAX_INT64 ? "None" : formatAmount(op.limit));
        break;
      case "manageData":
        row("Action", op.value ? "Store data in your account" : "Delete data from your account");
        for (const r of messageRows(op.name)) row("Name", r.value, r.warn);
        if (op.value) for (const r of messageRows(op.value)) row("Value", r.value, r.warn);
        break;
    }
    const from = op.source ?? tx.source;
    if (from !== address) row("From", from, plainAccount(from) === address ? undefined : "This is not the account you are signing with.");
  };
  tx.operations.forEach((op, i) => {
    if (tx.operations.length > 1) row("Step", `${i + 1} of ${tx.operations.length}`);
    one(op);
  });

  const { memo } = tx;
  if (memo.type === "text") for (const r of messageRows(memo.value)) row("Memo", r.value, r.warn);
  else if (memo.type === "id") row("Memo", String(memo.value));
  else if (memo.type !== "none") row("Memo", Array.from(memo.value, (b) => b.toString(16).padStart(2, "0")).join(""));
  if (tx.minTime) row("Not before", day(tx.minTime));
  if (tx.maxTime) row("Valid until", day(tx.maxTime));
  else row("Valid until", "Never expires", "Once signed, the site can send this at any time, even long from now.");
  if (tx.feeSource && plainAccount(tx.feeSource) !== address) row("Fee paid by", tx.feeSource);
  row("Network", STELLAR_CHAINS[chain]?.name ?? chain);
  return rows;
}

/**
 * A transaction with sequence number 0 can never apply. It exists for one purpose: SEP-10, where signing it logs an account in to the
 * domain its first operation names. Returns that domain, or null for an ordinary transaction. Throws bad_params for anything in between.
 */
export function loginDomain(tx: Transaction): string | null {
  if (tx.sequence !== 0n) return null;
  const first = tx.operations[0];
  const name = first?.type === "manageData" ? new TextDecoder().decode(first.name) : "";
  if (!name.endsWith(" auth") || !tx.operations.every((o) => o.type === "manageData")) throw new ByowError("bad_params", "A transaction with sequence number 0 can never apply.");
  return name.slice(0, -" auth".length);
}

// ---------------------------------------------------------------------------------------------
// Handlers

/** The Stellar half of a wallet: `createWalletServer({ info, ...stellarHandlers(o) })`, or combine() it with other families. */
export function stellarHandlers(o: StellarWalletOptions): HandlerSet {
  const now = o.now ?? Date.now;
  const maxFee = o.maxFee ?? 10_000_000n;
  const declined = () => new ByowError("user_rejected", "The user declined.");
  const who = (ctx: HandlerContext) => ({ origin: ctx.origin, originProof: ctx.originProof });
  const supported = (chain: string): void => {
    if (!o.signer.chains.includes(chain)) throw new ByowError("unsupported_chain", `${chain} is not supported by this wallet.`, { supported: o.signer.chains });
  };
  const account = async (chain: string) => {
    const a = await o.signer.getAccount(chain);
    return { address: a.address, key: a.signer ?? a.address };
  };
  type Held = Awaited<ReturnType<typeof account>>;
  /** Who signed, as the site will read it. A site that asked for the key itself, as one signer among several, gets that. */
  const signedAs = (a: Held, asked?: string): { address: string; signer?: string } => (a.key === a.address || asked === a.key ? { address: a.key } : { address: a.address, signer: a.key });
  /** The account check comes after approval: before it, a refusal would tell the site which account this wallet does not hold. */
  const assertAccount = (asked: string | undefined, a: Held) => {
    if (asked && asked !== a.address && asked !== a.key) throw new ByowError("wrong_account", "The wallet's account is not the one the site asked for.");
  };
  /** Sign, and check the answer before it leaves. */
  const sign = async (key: string, hash: Uint8Array, what: StellarSigning): Promise<Uint8Array> => {
    const signature = await o.signer.sign(hash, what);
    if (!(signature instanceof Uint8Array) || !verifySignature(key, hash, signature)) throw new Error("the signer signed something else, or with another key");
    return signature;
  };

  const connect: Handler = async (params, ctx): Promise<StellarConnectResult> => {
    const p = validateConnectParams(params);
    supported(p.chain);
    if (p.challenge !== undefined && ctx.origin === null) throw new ByowError("bad_params", "A sign-in proof needs an origin to be bound to, and this request has none.");
    const a = await account(p.chain);
    if (!(await o.review.connect({ ...who(ctx), chain: p.chain, network: STELLAR_CHAINS[p.chain]!.name, address: a.address, ...(p.challenge === undefined ? {} : { challenge: p.challenge }) }))) throw declined();
    assertWanted(ctx, now);
    if (p.challenge === undefined) return { address: a.address };
    // The wallet writes the origin it saw. The site never supplies it, so a proof cannot be collected for use elsewhere.
    const message = signInText({ origin: ctx.origin!, ...(ctx.link ? { link: ctx.link } : {}), blockchain: STELLAR_ACCOUNT_NAME, address: a.address, reference: p.chain.slice(STELLAR_FAMILY.length + 1), challenge: p.challenge, issuedAt: new Date(now()).toISOString() });
    const signature = await sign(a.key, hashMessage(message), { kind: "message", chain: p.chain, message: new TextEncoder().encode(message) });
    const { address, ...other } = signedAs(a);
    return { address, proof: { message, signature: toBase64(signature), ...other } };
  };

  const signMessage: Handler = async (params, ctx): Promise<StellarSignatureResult> => {
    const p = validateMessageParams(params);
    supported(p.chain);
    const message = p.message !== undefined ? new TextEncoder().encode(p.message) : fromBase64(p.data)!;
    assertOwnSignIn(new TextDecoder().decode(message), ctx.origin, ctx.link);
    const a = await account(p.chain);
    if (!(await o.review.sign({ what: "message", ...who(ctx), chain: p.chain, network: STELLAR_CHAINS[p.chain]!.name, address: a.address, ...(p.account ? { askedAccount: p.account } : {}), rows: messageRows(message) }))) throw declined();
    assertWanted(ctx, now);
    assertAccount(p.account, a);
    return { signature: toBase64(await sign(a.key, hashMessage(message), { kind: "message", chain: p.chain, message })), ...signedAs(a, p.account) };
  };

  const signTransaction: Handler = async (params, ctx): Promise<StellarSignResult> => {
    const p = validateSignParams(params);
    supported(p.chain);
    const envelope = envelopeOf(p.xdr);
    let tx: Transaction | null = null;
    let unread = "";
    try {
      tx = readTransaction(envelope);
    } catch (e) {
      if (!(e instanceof Unreadable)) throw e;
      unread = e.operation ? `This wallet cannot show you what ${e.operation} does.` : `This wallet cannot read this transaction: ${e.message}.`;
    }
    const domain = tx && loginDomain(tx);
    if (domain !== null && !(o.allowLogin?.(domain, ctx.origin) ?? (ctx.originProof === "browser" && hostOrigin(domain, ctx.origin!) === ctx.origin))) {
      throw new ByowError("unsupported_tx", `This would sign you in to ${domain.slice(0, 64)}, which is not the site that is asking.`);
    }
    const fee = feeOf(envelope);
    if (fee > maxFee) unsupported("The fee is above what this wallet will sign.");
    const a = await account(p.chain);
    const { coin, name } = STELLAR_CHAINS[p.chain]!;
    const rows = withNetwork(o.describe?.(p.xdr, p.chain, tx) ?? (domain !== null ? [{ label: "Action", value: `Sign in to ${domain}` }] : tx ? describeTx(tx, p.chain, a.address) : unsupported(unread)), name);
    const submit = p.submit && !!o.network && domain === null;
    const approved = await o.review.sign({
      what: "transaction",
      ...who(ctx),
      chain: p.chain,
      network: STELLAR_CHAINS[p.chain]!.name,
      address: a.address,
      ...(p.account ? { askedAccount: p.account } : {}),
      rows,
      ...(domain === null ? { fee: `up to ${formatAmount(fee)} ${coin}` } : {}),
      submit,
    });
    if (!approved) throw declined();
    assertWanted(ctx, now);
    assertAccount(p.account, a);

    const hash = transactionHash(envelope.signed, STELLAR_CHAINS[p.chain]!.passphrase);
    const signature = await sign(a.key, hash, { kind: "transaction", chain: p.chain, xdr: p.xdr });
    const xdr = toBase64(withSignatures(envelope, [{ hint: accountKey(a.key)!.slice(28), signature }]));
    const result: StellarSignResult = { xdr, hash: Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join(""), ...signedAs(a, p.account), submitted: false };
    if (!submit) return result;
    // The signed transaction goes back to the site whatever happens next: the network takes the same one only once, so the site
    // can submit it again, and only the ledger says whether it landed.
    ctx.signed?.(result);
    try {
      result.submitted = (await o.network!.submit(p.chain, xdr)).accepted === true;
    } catch {
      /* submitted stays false: the site has the transaction */
    }
    return result;
  };

  return {
    chains: o.signer.chains,
    handlers: { [STELLAR_CONNECT]: connect, [STELLAR_SIGN_MESSAGE]: signMessage, [STELLAR_SIGN]: signTransaction },
    transactions: { [STELLAR_FAMILY]: o.transactions ?? [...DEFAULT_OPERATIONS] },
  };
}
