// The Stellar profile: what BYOW means for stellar:pubnet and stellar:testnet. Shared by site and wallet. Zero dependencies
// beyond the hash.
//
// Three methods. stellar_connect shares an address, with a signed sign-in text when the site sends a nonce.
// stellar_signMessage signs a message the SEP-53 way. stellar_signTransaction signs a transaction the site has built
// completely (source, sequence number, fee and time limit included), so there is nothing for a wallet to fill: it adds its
// signature to exactly those bytes, or refuses.

import { fromBase64, toBase64 } from "../base64.js";
import { ByowError, isPlainObject, type Manifest, type Profile } from "../protocol.js";
import { TEXT_CHALLENGE_RE } from "../signin.js";
import { isAccount, isDestination } from "./strkey.js";
import { readTransaction, splitEnvelope, writePayment, type Asset, type Envelope, type Memo } from "./xdr.js";

export { accountAddress, isAccount } from "./strkey.js";
export type { Asset, Memo, Operation, Transaction } from "./xdr.js";

export const STELLAR_FAMILY = "stellar";
export const STELLAR_CONNECT = "stellar_connect";
export const STELLAR_SIGN_MESSAGE = "stellar_signMessage";
export const STELLAR_SIGN = "stellar_signTransaction";
/** What the sign-in text calls these accounts. */
export const STELLAR_ACCOUNT_NAME = "Stellar";

export interface StellarChain {
  name: string;
  coin: string;
  /** Part of every signature, so that one made for the test network means nothing on the public one. */
  passphrase: string;
  horizon: string;
}
export const STELLAR_CHAINS: Readonly<Record<string, StellarChain>> = {
  "stellar:pubnet": { name: "Stellar", coin: "XLM", passphrase: "Public Global Stellar Network ; September 2015", horizon: "https://horizon.stellar.org" },
  "stellar:testnet": { name: "Stellar Testnet", coin: "XLM", passphrase: "Test SDF Network ; September 2015", horizon: "https://horizon-testnet.stellar.org" },
};

// ---------------------------------------------------------------------------------------------
// Params and results

export interface StellarConnectParams {
  chain: string;
  challenge?: string;
}
export interface StellarProof {
  /** The sign-in text (CAIP-122). */
  message: string;
  /** Its SEP-53 signature, base64. */
  signature: string;
  /** Who signed, when it was not the account's own key but another of its signers. */
  signer?: string;
}
export interface StellarConnectResult {
  address: string;
  proof?: StellarProof;
}

export interface StellarMessageParams {
  chain: string;
  /** Text, signed as its UTF-8 bytes. Exactly one of message and data. */
  message?: string;
  /** Bytes, as base64. */
  data?: string;
  account?: string;
}
export interface StellarSignatureResult {
  address: string;
  /** SEP-53, base64. */
  signature: string;
  /** Who signed, when it was not the account's own key but another of its signers. */
  signer?: string;
}

export interface StellarSignParams {
  chain: string;
  /** A transaction envelope, base64. It may already carry other people's signatures. */
  xdr: string;
  /** Whose signature is wanted. It need not be the transaction's source: several people can sign one transaction. */
  account?: string;
  /** Ask the wallet to submit after signing. Default true. Either way the signed transaction comes back. */
  submit: boolean;
}
export interface StellarSignResult {
  /** The same envelope with the wallet's signature added, always. Submitting it twice is harmless. */
  xdr: string;
  hash: string;
  /** The account it was signed for. */
  address: string;
  /** Who signed, when it was not that account's own key. Whether this key may sign for it is the ledger's to say. */
  signer?: string;
  /** Whether the wallet handed it to the network. Not whether it succeeded: only the ledger says that. */
  submitted: boolean;
}

const badParams = (why: string): never => {
  throw new ByowError("bad_params", why);
};
function stellarChain(chain: unknown): string {
  if (typeof chain !== "string" || !Object.hasOwn(STELLAR_CHAINS, chain)) badParams("params.chain must be stellar:pubnet or stellar:testnet");
  return chain as string;
}
function stellarAccount(account: unknown): string | undefined {
  if (account !== undefined && !isAccount(account)) badParams("params.account must be a Stellar account (G...)");
  return account as string | undefined;
}

export function validateConnectParams(params: unknown): StellarConnectParams {
  if (!isPlainObject(params)) return badParams("params must be an object { chain, challenge? }");
  const chain = stellarChain(params.chain);
  const { challenge } = params;
  if (challenge !== undefined && (typeof challenge !== "string" || !TEXT_CHALLENGE_RE.test(challenge))) badParams("params.challenge must be 8-128 letters and digits");
  return { chain, ...(challenge === undefined ? {} : { challenge: challenge as string }) };
}

export function validateMessageParams(params: unknown): StellarMessageParams {
  if (!isPlainObject(params)) return badParams("params must be an object { chain, message or data, account? }");
  const chain = stellarChain(params.chain);
  const { message, data } = params;
  if ((message === undefined) === (data === undefined)) badParams("give exactly one of params.message (text) and params.data (base64)");
  if (message !== undefined && typeof message !== "string") badParams("params.message must be text");
  if (data !== undefined && fromBase64(data) === null) badParams("params.data must be base64");
  const account = stellarAccount(params.account);
  return { chain, ...(message === undefined ? { data: data as string } : { message: message as string }), ...(account ? { account } : {}) };
}

/** The envelope behind params.xdr. Throws bad_params when it is not one. */
export function envelopeOf(xdr: unknown): Envelope {
  const bytes = fromBase64(xdr);
  if (!bytes) return badParams("params.xdr must be a transaction envelope in base64");
  try {
    return splitEnvelope(bytes);
  } catch (e) {
    return badParams(`params.xdr: ${(e as Error).message}`);
  }
}

/** What a transaction MEANS is the wallet's to judge, so only its outline is checked here. */
export function validateSignParams(params: unknown): StellarSignParams {
  if (!isPlainObject(params)) return badParams("params must be an object { chain, xdr, account?, submit? }");
  const chain = stellarChain(params.chain);
  envelopeOf(params.xdr);
  const account = stellarAccount(params.account);
  const { submit } = params;
  if (submit !== undefined && typeof submit !== "boolean") badParams("params.submit must be true or false");
  return { chain, xdr: params.xdr as string, ...(account ? { account } : {}), submit: submit !== false };
}

const bad = (why: string): never => {
  throw new ByowError("invalid_response", `wallet result invalid: ${why}`);
};
const resultAccount = (v: unknown, name = "address"): string => (isAccount(v) ? v : bad(`${name} is not a Stellar account`));
/** A signer that is the account itself is not another signer. */
const resultSigner = (r: Record<string, unknown>): { signer?: string } => (r.signer === undefined || r.signer === r.address ? {} : { signer: resultAccount(r.signer, "signer") });
const resultSignature = (v: unknown): string => (fromBase64(v)?.length === 64 ? (v as string) : bad("signature is not 64 bytes of base64"));

export function parseConnectResult(result: unknown, asked: Record<string, unknown>): StellarConnectResult {
  if (!isPlainObject(result)) return bad("result is not an object");
  const address = resultAccount(result.address);
  const { proof } = result;
  if (proof === undefined) return asked.challenge === undefined ? { address } : bad("a challenge was sent but no proof came back");
  if (!isPlainObject(proof) || typeof proof.message !== "string" || proof.message.length > 4096) return bad("proof must be { message, signature }");
  return { address, proof: { message: proof.message, signature: resultSignature(proof.signature), ...resultSigner({ ...proof, address }) } };
}

export function parseSignatureResult(result: unknown): StellarSignatureResult {
  if (!isPlainObject(result)) return bad("result is not an object");
  return { address: resultAccount(result.address), signature: resultSignature(result.signature), ...resultSigner(result) };
}

export function parseSignResult(result: unknown): StellarSignResult {
  if (!isPlainObject(result)) return bad("result is not an object");
  const { xdr, hash, submitted } = result;
  if (fromBase64(xdr) === null) return bad("xdr is not base64");
  if (typeof hash !== "string" || !/^[0-9a-fA-F]{64}$/.test(hash)) return bad("hash is not 32 bytes of hex");
  if (typeof submitted !== "boolean") return bad("submitted must be true or false");
  return { xdr: xdr as string, hash: hash.toLowerCase(), address: resultAccount(result.address), ...resultSigner(result), submitted };
}

declare module "../protocol.js" {
  interface Methods {
    stellar_connect: { params: StellarConnectParams; result: StellarConnectResult };
    stellar_signMessage: { params: { chain: string; message?: string; data?: string | Uint8Array; account?: string }; result: StellarSignatureResult };
    stellar_signTransaction: { params: { chain: string; xdr: string; account?: string; submit?: boolean }; result: StellarSignResult };
  }
}

export const stellar: Profile = {
  family: STELLAR_FAMILY,
  methods: [STELLAR_CONNECT, STELLAR_SIGN_MESSAGE, STELLAR_SIGN],
  connect: STELLAR_CONNECT,

  prepareParams(method, params) {
    return method === STELLAR_SIGN_MESSAGE && params.data instanceof Uint8Array ? { ...params, data: toBase64(params.data) } : params;
  },

  validateParams(method, params) {
    if (method === STELLAR_CONNECT) validateConnectParams(params);
    else if (method === STELLAR_SIGN_MESSAGE) validateMessageParams(params);
    else validateSignParams(params);
  },

  /** The wallet says which operations it signs, by their SDK names. One this cannot read is left for the wallet to judge. */
  preflight(method: string, params: Record<string, unknown>, manifest: Manifest) {
    const signs = manifest.transactions?.[STELLAR_FAMILY];
    if (method !== STELLAR_SIGN || !Array.isArray(signs)) return;
    let types: string[];
    try {
      types = readTransaction(envelopeOf(params.xdr)).operations.map((o) => o.type);
    } catch {
      return;
    }
    const missing = types.find((t) => !signs.includes(t));
    if (missing) throw new ByowError("unsupported_tx", `This wallet does not sign ${missing} operations.`, { wallet: signs });
  },

  parseResult(method, result, params) {
    if (method === STELLAR_CONNECT) return parseConnectResult(result, params);
    return method === STELLAR_SIGN ? parseSignResult(result) : parseSignatureResult(result);
  },
};

// ---------------------------------------------------------------------------------------------
// The transaction most sites need, without an SDK

/** "12.5" -> 125000000n: seven decimals, exactly. Throws bad_params on anything else. */
export function toStroops(amount: string): bigint {
  const m = typeof amount === "string" ? /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(amount) : null;
  const n = m ? BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? "").padEnd(7, "0")) : 0n;
  return n > 0n && n < 1n << 63n ? n : badParams("amount must be a positive number as text, with at most 7 decimals");
}

export interface PaymentRequest {
  /** The account that pays: the one the user connected. */
  source: string;
  /** That account's current sequence number, from the ledger (Horizon: GET /accounts/{source}). The payment uses the next one. */
  sequence: string | bigint;
  destination: string;
  /** As people write it: "12.5". */
  amount: string;
  /** A token. Absent means XLM. */
  asset?: { code: string; issuer: string };
  /** Ties the payment to an invoice. Text of up to 28 bytes, or a number. */
  memo?: string | bigint;
  /** In 10^-7 XLM. Default 100,000 (0.01 XLM): the most it can cost. It usually costs 100. */
  fee?: number;
  /** How long the network may still take it. Default 600 seconds. */
  validForSeconds?: number;
  /** Unix ms. Injected for tests. */
  now?: number;
}

/** One payment, ready for stellar_signTransaction. */
export function buildPayment(p: PaymentRequest): string {
  if (!isAccount(p.source)) badParams("source must be a Stellar account (G...)");
  if (!isDestination(p.destination)) badParams("destination must be a Stellar account (G... or M...)");
  if (p.asset && (!isAccount(p.asset.issuer) || !/^[A-Za-z0-9]{1,12}$/.test(p.asset.code))) badParams("asset must be { code, issuer }");
  const sequence = /^\d{1,19}$/.test(String(p.sequence)) ? BigInt(p.sequence) : badParams("sequence must be the account's sequence number");
  const fee = p.fee ?? 100_000;
  if (!Number.isInteger(fee) || fee < 100 || fee > 0xffffffff) badParams("fee must be a whole number of at least 100");
  const text = typeof p.memo === "string" ? new TextEncoder().encode(p.memo) : null;
  if (text && text.length > 28) badParams("a memo holds at most 28 bytes of text");
  if (typeof p.memo === "bigint" && (p.memo < 0n || p.memo >= 1n << 64n)) badParams("a numeric memo is a 64-bit number");
  const memo: Memo = p.memo === undefined ? { type: "none" } : text ? { type: "text", value: text } : { type: "id", value: BigInt(p.memo) };
  const maxTime = BigInt(Math.floor((p.now ?? Date.now()) / 1000) + (p.validForSeconds ?? 600));
  const asset: Asset = p.asset ?? "native";
  return toBase64(writePayment({ source: p.source, sequence: sequence + 1n, fee, maxTime, memo, destination: p.destination, asset, amount: toStroops(p.amount) }));
}
