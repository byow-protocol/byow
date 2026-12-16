// Verification on EVM chains: what lets a site accept a wallet it has never heard of. Runs on a server or in the page.
//
// An account with its own key is checked with mathematics alone. A smart account has no key: only its contract can say what it
// signed, so checking one takes an `rpc` for the chain. Everything that takes `rpc` works without it, for accounts that
// have a key, and says so when it needed to ask.

import { ByowError, type Profile } from "../protocol.js";
import { checkSignInText, expectation, type SignInOptions } from "../signin.js";
import { checksumAddress, concat, decodeTx, fromHex, hashMessage, isAddress, isHex, parseQuantity, recoverAddress, sameAddress, toHex, word, type DecodedTx } from "./encoding.js";
import {
  EVM_ACCOUNT_NAME,
  EVM_CONNECT,
  EVM_FAMILY,
  EVM_SEND,
  EVM_SIGN_MESSAGE,
  evm,
  evmChainId,
  hashTypedData,
  parseConnectResult,
  parseSendResult,
  parseSignatureResult,
  prepareParams,
  validateMessageParams,
  validateSendParams,
  validateTypedDataParams,
  type EvmTx,
  type EvmTxInput,
} from "./profile.js";
import { assertChain, isRevert, rpcFor, type Ask, type RpcSource } from "./rpc.js";
import { SIGNATURE_VALIDATOR } from "./validator.js";

export type { Rpc, RpcSource } from "./rpc.js";
export { hashMessage } from "./encoding.js";
export { hashTypedData } from "./typed-data.js";

// ---------------------------------------------------------------------------------------------
// Signatures

export type SignatureCheck =
  | { ok: true; /** "key": the address's own key signed. "contract": the account is a contract, and it accepted the signature just now. */ by: "key" | "contract" }
  | { ok: false; reason: string };

/**
 * Ask the account's contract, in one read-only call that needs nothing deployed: ERC-1271 for an account that exists, ERC-6492
 * for one that has not been created yet.
 */
async function contractAccepts(ask: Ask, chain: string, address: string, hash: Uint8Array, signature: string): Promise<boolean> {
  await assertChain(ask, chain);
  const sig = fromHex(signature);
  const padded = concat(sig, new Uint8Array((32 - (sig.length % 32)) % 32));
  const args = concat(word(BigInt(address)), hash, word(96n), word(BigInt(sig.length)), padded);
  try {
    const answer = await ask("eth_call", [{ data: SIGNATURE_VALIDATOR + toHex(args).slice(2) }, "latest"]);
    return typeof answer === "string" && /^0x0{0,62}01$/.test(answer);
  } catch (e) {
    if (isRevert(e)) return false; // the contract, or the validator, said no
    throw e; // the node did not answer: not a verdict on the signature
  }
}

/**
 * Did this address sign this 32-byte hash? Pass `hashMessage(text)` or `hashTypedData(typedData)`. Throws only when `rpc` could
 * not be asked, which says nothing about the signature.
 */
export async function verifySignature(address: string, hash: Uint8Array, signature: string, o: { chain: string; rpc?: RpcSource }): Promise<SignatureCheck> {
  const no = (reason: string): SignatureCheck => ({ ok: false, reason });
  if (!isAddress(address)) return no("not an address");
  if (!isHex(signature) || signature.length < 4) return no("the signature is not hex");
  // Only the address's own key can produce a signature that recovers to it, so this needs no chain.
  const signer = signature.length === 132 ? recoverAddress(hash, fromHex(signature)) : null;
  if (signer !== null && sameAddress(signer, address)) return { ok: true, by: "key" };
  const ask = rpcFor(o.rpc, o.chain);
  if (!ask) return no("not signed by this address's own key. If it is a smart account only its contract can say: pass { rpc } for the chain");
  return (await contractAccepts(ask, o.chain, address, hash, signature)) ? { ok: true, by: "contract" } : no(`not signed by this address's own key, and no contract at it on ${o.chain} accepts the signature`);
}

// ---------------------------------------------------------------------------------------------
// Sign-in

export type SignInCheck = { ok: true; address: string; by: "key" | "contract"; /** When the wallet says it signed, unix seconds. */ iat: number; /** Where the answer went, when the sign-in came by link. */ link?: string } | { ok: false; reason: string };

export interface SignInExpectation {
  /** The origin YOU serve, or a list of them. Never read it from the request. */
  origin: string | readonly string[];
  /** Where YOUR links send their answers: your return page's URL, your mailbox's URL. Absent: you take no sign-ins by link (SPEC 8.6). */
  links?: readonly string[];
  chain: string;
  /** The nonce YOU issued. Single use: delete it before you call this. */
  challenge: string;
  /** Needed for smart accounts only. */
  rpc?: RpcSource;
  /** Unix ms. Default Date.now(). */
  now?: number;
  /** How old a proof may be. Default 600 seconds. */
  maxAgeSeconds?: number;
}

/**
 * Is this a sign-in proof ({ message, signature }) for THIS site and THIS nonce, by the account it names? An `ok` is a proven
 * address. The message is ERC-4361 text; it must be exactly the one a BYOW wallet writes, with nothing added.
 */
export async function verifySignIn(proof: unknown, want: SignInExpectation): Promise<SignInCheck> {
  const no = (reason: string): SignInCheck => ({ ok: false, reason });
  const { message, signature } = (typeof proof === "object" && proof !== null ? proof : {}) as { message?: unknown; signature?: unknown };
  if (typeof message !== "string" || typeof signature !== "string") return no("not a proof: it must be { message, signature }");
  const address = message.split("\n", 2)[1];
  if (!isAddress(address)) return no("the sign-in text names no address");
  const text = checkSignInText(message, {
    origin: want.origin,
    ...(want.links ? { links: want.links } : {}),
    blockchain: EVM_ACCOUNT_NAME,
    address: checksumAddress(address),
    reference: want.chain.slice(EVM_FAMILY.length + 1),
    challenge: want.challenge,
    ...(want.now === undefined ? {} : { now: want.now }),
    ...(want.maxAgeSeconds === undefined ? {} : { maxAgeSeconds: want.maxAgeSeconds }),
  });
  if (!text.ok) return no(text.reason);
  const signed = await verifySignature(address, hashMessage(message), signature, want);
  return signed.ok ? { ok: true, address: checksumAddress(address), by: signed.by, iat: text.iat, ...(text.link ? { link: text.link } : {}) } : no(signed.reason);
}

// ---------------------------------------------------------------------------------------------
// Signed transactions

export type TxCheck = { ok: true; hash: string; from: string; tx: DecodedTx["tx"] } | { ok: false; reason: string };

const KNOWN_FIELDS = new Set(["to", "value", "data", "gas", "gasPrice", "maxFeePerGas", "maxPriorityFeePerGas", "nonce", "type", "accessList", "from", "chainId"]);

/**
 * Did the wallet sign what the site asked for? `to`, `value`, `data` and the access list must be exactly the request's (absent
 * means none), any gas, fee or nonce the site set must be unchanged, and it must be for this chain. `from` is proven by the
 * signature. Use it on a server that kept the request, before submitting `raw` yourself.
 */
export function checkSignedTx(requested: EvmTxInput, raw: string, o: { chain: string; account?: string }): TxCheck {
  const no = (reason: string): TxCheck => ({ ok: false, reason });
  const asked = validateSendParams(prepareParams(EVM_SEND, { chain: o.chain, tx: requested, ...(o.account === undefined ? {} : { account: o.account }) }));
  if (!isHex(raw)) return no("raw is not hex");
  let signed: DecodedTx;
  try {
    signed = decodeTx(fromHex(raw));
  } catch (e) {
    return no((e as Error).message);
  }
  const { tx, from, hash } = signed;
  const want = asked.tx;
  for (const [k, v] of Object.entries(want)) if (v !== undefined && !KNOWN_FIELDS.has(k)) return no(`the wallet dropped ${k}`);
  if (tx.chainId !== evmChainId(o.chain)) return no("signed for a different chain");
  if (asked.account !== undefined && !sameAddress(from, asked.account)) return no("signed by a different account");
  if ((want.to ?? null) === null ? tx.to !== null : tx.to === null || !sameAddress(tx.to, want.to!)) return no("the wallet changed to");
  if (tx.value !== (parseQuantity(want.value) ?? 0n)) return no("the wallet changed value");
  if (tx.data !== (want.data ?? "0x").toLowerCase()) return no("the wallet changed data");
  const list = (l: EvmTx["accessList"]) => JSON.stringify((l ?? []).map((e) => [e.address.toLowerCase(), e.storageKeys.map((k) => k.toLowerCase())]));
  if (list(tx.accessList) !== list(want.accessList)) return no("the wallet changed accessList");
  const fees: [string, bigint | undefined][] = [["gas", tx.gas], ["nonce", tx.nonce], ["type", BigInt(tx.type)], ["gasPrice", tx.gasPrice], ["maxFeePerGas", tx.maxFeePerGas], ["maxPriorityFeePerGas", tx.maxPriorityFeePerGas]];
  for (const [k, v] of fees) {
    const set = parseQuantity(want[k as keyof EvmTx]);
    if (set !== null && set !== v) return no(`the wallet changed ${k}`);
  }
  return { ok: true, hash, from, tx };
}

// ---------------------------------------------------------------------------------------------
// Payments, on the chain

export interface PaymentExpectation {
  chain: string;
  rpc: RpcSource;
  /** The account the user signed in with. Without this, anyone could claim somebody else's payment. */
  from: string;
  to: string;
  /** In the smallest unit: wei for the chain's coin, the token's own for a token. */
  amount: bigint;
  /** An ERC-20 contract. Absent means the chain's own coin. */
  token?: string;
  /** Blocks that must include it, its own counted. Default 1. */
  confirmations?: number;
}

export type PaymentCheck =
  | { ok: true; hash: string; blockNumber: number; confirmations: number }
  | { ok: false; reason: string; /** True when the answer may still change: ask again in a few seconds. */ pending: boolean };

const TRANSFER_EVENT = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"; // Transfer(address,address,uint256)

/**
 * Has this transaction paid this invoice? The chain is the only thing believed: the hash is just where to look. A hash pays for
 * one thing once, so record the hashes you have accepted and refuse a second use. Throws when the rpc cannot be asked.
 */
export async function checkPayment(hash: string, want: PaymentExpectation): Promise<PaymentCheck> {
  const no = (reason: string, pending = false): PaymentCheck => ({ ok: false, reason, pending });
  if (!isHex(hash) || hash.length !== 66) return no("not a transaction hash");
  if (!isAddress(want.from) || !isAddress(want.to) || (want.token !== undefined && !isAddress(want.token))) throw new TypeError("checkPayment needs valid from, to and token addresses");
  if (typeof want.amount !== "bigint" || want.amount <= 0n) throw new TypeError("checkPayment needs a positive bigint amount");
  const ask = rpcFor(want.rpc, want.chain);
  if (!ask) throw new TypeError(`no rpc for ${want.chain}`);
  await assertChain(ask, want.chain);

  const receipt = (await ask("eth_getTransactionReceipt", [hash])) as { status?: unknown; blockNumber?: unknown; transactionHash?: unknown; logs?: unknown } | null;
  if (!receipt) return no("not in a block yet", true);
  if (String(receipt.transactionHash).toLowerCase() !== hash.toLowerCase()) throw new Error("the rpc answered about another transaction");
  if (parseQuantity(receipt.status) !== 1n) return no("the transaction failed");
  const block = parseQuantity(receipt.blockNumber);
  const head = parseQuantity(await ask("eth_blockNumber", []));
  if (block === null || head === null) throw new Error("the rpc did not say which block it is in");
  const confirmations = Number(head - block) + 1;
  if (confirmations < (want.confirmations ?? 1)) return no(`${confirmations} of ${want.confirmations ?? 1} confirmations`, true);

  if (want.token === undefined) {
    const tx = (await ask("eth_getTransactionByHash", [hash])) as { from?: unknown; to?: unknown; value?: unknown } | null;
    if (!tx) return no("not in a block yet", true);
    if (!isAddress(tx.from) || !sameAddress(tx.from, want.from)) return no("not sent by the account that signed in (a smart account pays through another contract: take a token payment, which leaves a record)");
    if (!isAddress(tx.to) || !sameAddress(tx.to, want.to)) return no("paid to a different address");
    if (parseQuantity(tx.value) !== want.amount) return no("a different amount");
  } else {
    const topic = (address: string) => "0x" + address.slice(2).toLowerCase().padStart(64, "0");
    const logs = Array.isArray(receipt.logs) ? (receipt.logs as { address?: unknown; topics?: unknown; data?: unknown; removed?: unknown }[]) : [];
    const paid = logs.some((l) => {
      const t = Array.isArray(l.topics) ? l.topics.map((x) => String(x).toLowerCase()) : [];
      return l.removed !== true && isAddress(l.address) && sameAddress(l.address, want.token!) && t.length === 3 && t[0] === TRANSFER_EVENT && t[1] === topic(want.from) && t[2] === topic(want.to) && isHex(l.data) && l.data.length === 66 && BigInt(l.data) === want.amount;
    });
    if (!paid) return no("no transfer of exactly this amount of this token between these accounts");
  }
  return { ok: true, hash: hash.toLowerCase(), blockNumber: Number(block), confirmations };
}

// ---------------------------------------------------------------------------------------------
// The checking profile

export interface EvmVerifiedOptions extends SignInOptions {
  /** Where to ask about smart accounts, which have no key to check against. Without it their signatures are refused, with a reason that says so. */
  rpc?: RpcSource;
}

/**
 * Register this instead of `evm`, and the SDK verifies each answer before your code sees it: a sign-in proof must be for this
 * origin and this nonce, a signature must be by the account it names over what was asked, and a signed transaction must be
 * the one that was asked for. On a server, pass it to `verifyAccount`.
 */
export function evmVerified(opts: EvmVerifiedOptions = {}): Profile {
  const fail = (why: string): never => {
    throw new ByowError("invalid_response", `wallet answer failed verification: ${why}`);
  };
  const rpc = opts.rpc === undefined ? {} : { rpc: opts.rpc };
  return {
    ...evm,
    verifies: true,
    async parseResult(method, result, params, via) {
      const chain = String(params.chain);
      if (method === EVM_CONNECT) {
        const r = parseConnectResult(result, params);
        // A proof nobody asked for is bound to no nonce of ours: drop it rather than hand on something unverified.
        if (params.challenge === undefined || r.proof === undefined) return { address: r.address };
        const check = await verifySignIn(r.proof, { ...expectation(opts, params, via), ...rpc });
        if (!check.ok) return fail(check.reason);
        return check.address === r.address ? { ...r, ...(check.link ? { link: check.link } : {}) } : fail("the proof is for a different account than the one returned");
      }
      if (method === EVM_SEND) {
        const r = parseSendResult(result);
        if (r.raw === undefined) return { ...r, verified: false }; // a smart account's, or a wallet that only tells a hash: the chain has to show it
        const asked = validateSendParams(params);
        const check = checkSignedTx(asked.tx, r.raw, { chain, ...(asked.account ? { account: asked.account } : {}) });
        if (!check.ok) return fail(check.reason);
        return check.hash === r.hash ? { ...r, verified: true } : fail("the hash returned is not the hash of the signed transaction");
      }
      const r = parseSignatureResult(result);
      const asked = method === EVM_SIGN_MESSAGE ? validateMessageParams(params) : validateTypedDataParams(params);
      if (asked.account && !sameAddress(asked.account, r.address)) return fail("signed by a different account");
      const hash = "typedData" in asked ? hashTypedData(asked.typedData) : hashMessage(asked.message ?? fromHex(asked.data!));
      const check = await verifySignature(r.address, hash, r.signature, { chain, ...rpc });
      return check.ok ? r : fail(check.reason);
    },
  };
}
