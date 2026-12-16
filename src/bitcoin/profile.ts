// The Bitcoin profile: what BYOW means for the chains bip122:<start of the first block's hash>. Shared by site and wallet.
// Optional peer dependency: @scure/btc-signer.
//
// bip122_connect shares an address, with a BIP-322 signature of the sign-in text when the site sends a nonce.
// bip122_sendTransfer pays addresses: the wallet picks the coins, the change and the fee, as it would for its own user.
// bip122_signPsbt is for a site that has built the transaction itself. bip122_signMessage signs a message.

import { PSBTCombine, RawTx, Transaction } from "@scure/btc-signer";
import { fromBase64 } from "../base64.js";
import { ByowError, isPlainObject, type Profile } from "../protocol.js";
import { TEXT_CHALLENGE_RE } from "../signin.js";
import { BITCOIN_CHAINS, fromHex, parseAddress } from "./address.js";

export { BITCOIN, BITCOIN_CHAINS, BITCOIN_SIGNET, BITCOIN_TESTNET4, parseAddress, type BitcoinChain } from "./address.js";

export const BITCOIN_FAMILY = "bip122";
export const BITCOIN_CONNECT = "bip122_connect";
export const BITCOIN_SIGN_MESSAGE = "bip122_signMessage";
export const BITCOIN_SIGN_PSBT = "bip122_signPsbt";
export const BITCOIN_SEND = "bip122_sendTransfer";
/** What the sign-in text calls these accounts. */
export const BITCOIN_ACCOUNT_NAME = "Bitcoin";

// ---------------------------------------------------------------------------------------------
// Params and results

export interface BitcoinConnectParams {
  chain: string;
  challenge?: string;
}
export interface BitcoinProof {
  /** The sign-in text (CAIP-122). */
  message: string;
  /** Its BIP-322 signature. */
  signature: string;
}
export interface BitcoinConnectResult {
  address: string;
  /** 33 bytes of hex, for a site that builds transactions. For a taproot address it is the key before the tweak (BIP-86). */
  publicKey?: string;
  proof?: BitcoinProof;
}

export interface BitcoinMessageParams {
  chain: string;
  message: string;
  account?: string;
}
export interface BitcoinSignatureResult {
  address: string;
  signature: string;
}

/** `amount` in satoshis, as text. */
export interface Recipient {
  address: string;
  amount: string;
}
/** As a developer writes it. */
export interface RecipientInput {
  address: string;
  amount: string | bigint | number;
}
export interface BitcoinSendParams {
  chain: string;
  recipients: Recipient[];
  account?: string;
}
export interface BitcoinSendResult {
  txid: string;
  /** Whether the wallet handed it to the network. Not whether it was mined: only the chain says that. */
  submitted: boolean;
  /** The signed transaction, hex. */
  tx?: string;
  /** Set by bitcoinVerified: true when `tx` was checked against what you asked for. Without it the txid is only a claim. */
  verified?: boolean;
}

export interface BitcoinPsbtParams {
  chain: string;
  /** Base64. It may hold other people's inputs and signatures. The wallet signs the inputs that are its account's. */
  psbt: string;
  account?: string;
  /** Ask the wallet to submit, once every input is signed. Default true. Either way it all comes back. */
  submit: boolean;
}
export interface BitcoinPsbtResult {
  /** The same transaction with the wallet's signatures added, always. */
  psbt: string;
  submitted: boolean;
  /** Present when every input is signed: the transaction as it is submitted, hex, and its id. */
  tx?: string;
  txid?: string;
}

const badParams = (why: string): never => {
  throw new ByowError("bad_params", why);
};
function bitcoinChain(chain: unknown): string {
  if (typeof chain !== "string" || !Object.hasOwn(BITCOIN_CHAINS, chain)) badParams("params.chain must be a Bitcoin network, such as bip122:000000000019d6689c085ae165831e93");
  return chain as string;
}
function bitcoinAddress(v: unknown, chain: string, name: string): string {
  return parseAddress(v, chain)?.address ?? badParams(`${name} must be an address on ${BITCOIN_CHAINS[chain]!.name}`);
}
const account = (v: unknown, chain: string): { account?: string } => (v === undefined ? {} : { account: bitcoinAddress(v, chain, "params.account") });

export function validateConnectParams(params: unknown): BitcoinConnectParams {
  if (!isPlainObject(params)) return badParams("params must be an object { chain, challenge? }");
  const chain = bitcoinChain(params.chain);
  const { challenge } = params;
  if (challenge !== undefined && (typeof challenge !== "string" || !TEXT_CHALLENGE_RE.test(challenge))) badParams("params.challenge must be 8-128 letters and digits");
  return { chain, ...(challenge === undefined ? {} : { challenge: challenge as string }) };
}

export function validateMessageParams(params: unknown): BitcoinMessageParams {
  if (!isPlainObject(params)) return badParams("params must be an object { chain, message, account? }");
  const chain = bitcoinChain(params.chain);
  if (typeof params.message !== "string") return badParams("params.message must be text");
  return { chain, message: params.message, ...account(params.account, chain) };
}

/** Every bitcoin there will ever be, in satoshis. */
const MAX_SATS = 2_100_000_000_000_000n;

export function validateSendParams(params: unknown): BitcoinSendParams {
  if (!isPlainObject(params)) return badParams("params must be an object { chain, recipients, account? }");
  const chain = bitcoinChain(params.chain);
  const { recipients } = params;
  if (!Array.isArray(recipients) || recipients.length === 0 || recipients.length > 20) return badParams("params.recipients must list 1 to 20 of { address, amount }");
  let total = 0n;
  const list = recipients.map((r, i) => {
    if (!isPlainObject(r) || typeof r.amount !== "string" || !/^[1-9]\d{0,15}$/.test(r.amount)) return badParams(`recipients[${i}].amount must be a whole number of satoshis, as text`);
    total += BigInt(r.amount);
    for (const k of Object.keys(r)) if (k !== "address" && k !== "amount") badParams(`recipients[${i}].${k.slice(0, 40)} is not something a payment has`);
    return { address: bitcoinAddress(r.address, chain, `recipients[${i}].address`), amount: r.amount };
  });
  if (total > MAX_SATS) badParams("that is more bitcoin than there is");
  return { chain, recipients: list, ...account(params.account, chain) };
}

/** Records this code does not know are somebody else's, and are passed on as they are (BIP-174). */
const OPTIONS = { allowUnknownInputs: true, allowUnknownOutputs: true, allowUnknownVersion: true, disableScriptCheck: true, unknown: "ignore", proprietary: "ignore" } as const;

/** Read a PSBT. null when it is not one. */
export function readPsbt(text: unknown): Transaction | null {
  const bytes = fromBase64(text);
  if (!bytes) return null;
  try {
    return Transaction.fromPSBT(bytes, OPTIONS);
  } catch {
    return null;
  }
}

/** What a transaction does, without who signed it: the part that must not change. */
export function outline(rawTx: Uint8Array): string {
  const t = RawTx.decode(rawTx);
  const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return JSON.stringify([t.version, t.lockTime, t.inputs.map((i) => [hex(i.txid), i.index, i.sequence]), t.outputs.map((o) => [String(o.amount), hex(o.script)])]);
}

export function validatePsbtParams(params: unknown): BitcoinPsbtParams {
  if (!isPlainObject(params)) return badParams("params must be an object { chain, psbt, account?, submit? }");
  const chain = bitcoinChain(params.chain);
  const tx = readPsbt(params.psbt);
  if (!tx) return badParams("params.psbt must be a PSBT in base64");
  if (tx.inputsLength === 0 || tx.outputsLength === 0) badParams("the PSBT has no inputs, or no outputs");
  const { submit } = params;
  if (submit !== undefined && typeof submit !== "boolean") badParams("params.submit must be true or false");
  return { chain, psbt: params.psbt as string, ...account(params.account, chain), submit: submit !== false };
}

const bad = (why: string): never => {
  throw new ByowError("invalid_response", `wallet result invalid: ${why}`);
};
const resultAddress = (v: unknown, chain: unknown): string => parseAddress(v, String(chain))?.address ?? bad("address is not a Bitcoin address on this network");
const resultText = (v: unknown, name: string, max: number): string => (typeof v === "string" && v.length > 0 && v.length <= max ? v : bad(`${name} is missing or too long`));
const txidOf = (v: unknown): string => (typeof v === "string" && /^[0-9a-fA-F]{64}$/.test(v) ? v.toLowerCase() : bad("txid is not 32 bytes of hex"));
const rawOf = (v: unknown): string => {
  const raw = fromHex(v);
  return raw && raw.length > 60 ? (v as string).toLowerCase() : bad("tx is not a transaction in hex");
};

export function parseConnectResult(result: unknown, asked: Record<string, unknown>): BitcoinConnectResult {
  if (!isPlainObject(result)) return bad("result is not an object");
  const address = resultAddress(result.address, asked.chain);
  const { publicKey, proof } = result;
  if (publicKey !== undefined && (typeof publicKey !== "string" || !/^0[23][0-9a-fA-F]{64}$/.test(publicKey))) return bad("publicKey is not 33 bytes of hex");
  const base = { address, ...(publicKey === undefined ? {} : { publicKey: (publicKey as string).toLowerCase() }) };
  if (proof === undefined) return asked.challenge === undefined ? base : bad("a challenge was sent but no proof came back");
  if (!isPlainObject(proof) || typeof proof.message !== "string" || proof.message.length > 4096) return bad("proof must be { message, signature }");
  return { ...base, proof: { message: proof.message, signature: resultText(proof.signature, "proof.signature", 20_000) } };
}

export function parseSignatureResult(result: unknown, asked: Record<string, unknown>): BitcoinSignatureResult {
  if (!isPlainObject(result)) return bad("result is not an object");
  return { address: resultAddress(result.address, asked.chain), signature: resultText(result.signature, "signature", 20_000) };
}

export function parseSendResult(result: unknown): BitcoinSendResult {
  if (!isPlainObject(result)) return bad("result is not an object");
  if (typeof result.submitted !== "boolean") return bad("submitted must be true or false");
  if (!result.submitted && result.tx === undefined) return bad("the transaction was not submitted and did not come back");
  return { txid: txidOf(result.txid), submitted: result.submitted, ...(result.tx === undefined ? {} : { tx: rawOf(result.tx) }) };
}

export function parsePsbtResult(result: unknown): BitcoinPsbtResult {
  if (!isPlainObject(result)) return bad("result is not an object");
  if (typeof result.submitted !== "boolean") return bad("submitted must be true or false");
  if (fromBase64(result.psbt) === null) return bad("psbt is not base64");
  if ((result.tx === undefined) !== (result.txid === undefined)) return bad("tx and txid come together");
  if (result.submitted && result.tx === undefined) return bad("it says it submitted a transaction that is not finished");
  return { psbt: result.psbt as string, submitted: result.submitted, ...(result.tx === undefined ? {} : { tx: rawOf(result.tx), txid: txidOf(result.txid) }) };
}

declare module "../protocol.js" {
  interface Methods {
    bip122_connect: { params: BitcoinConnectParams; result: BitcoinConnectResult };
    bip122_signMessage: { params: BitcoinMessageParams; result: BitcoinSignatureResult };
    bip122_sendTransfer: { params: { chain: string; recipients: readonly RecipientInput[]; account?: string }; result: BitcoinSendResult };
    bip122_signPsbt: { params: { chain: string; psbt: string; account?: string; submit?: boolean }; result: BitcoinPsbtResult };
  }
}

export const bitcoin: Profile = {
  family: BITCOIN_FAMILY,
  methods: [BITCOIN_CONNECT, BITCOIN_SIGN_MESSAGE, BITCOIN_SEND, BITCOIN_SIGN_PSBT],
  connect: BITCOIN_CONNECT,

  /** Amounts may be written as a bigint. A number with a fraction is almost always bitcoin where satoshis belong, so it is refused. */
  prepareParams(method, params) {
    if (method !== BITCOIN_SEND || !Array.isArray(params.recipients)) return params;
    const text = (v: unknown) => (typeof v === "bigint" || (typeof v === "number" && Number.isSafeInteger(v)) ? String(v) : v);
    return { ...params, recipients: params.recipients.map((r) => (isPlainObject(r) ? { ...r, amount: text(r.amount) } : r)) };
  },

  validateParams(method, params) {
    if (method === BITCOIN_CONNECT) validateConnectParams(params);
    else if (method === BITCOIN_SIGN_MESSAGE) validateMessageParams(params);
    else if (method === BITCOIN_SEND) validateSendParams(params);
    else validatePsbtParams(params);
  },

  parseResult(method, result, params) {
    if (method === BITCOIN_CONNECT) return parseConnectResult(result, params);
    if (method === BITCOIN_SIGN_MESSAGE) return parseSignatureResult(result, params);
    return method === BITCOIN_SEND ? parseSendResult(result) : parsePsbtResult(result);
  },
};

/** Put together the signatures several people added to one PSBT. */
export function combinePsbts(psbts: string[]): string {
  const all = psbts.map((p) => fromBase64(p) ?? badParams("not a PSBT in base64"));
  return btoa(String.fromCharCode(...PSBTCombine(all, OPTIONS)));
}
