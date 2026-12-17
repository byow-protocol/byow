// EVM handlers for the wallet kit. A wallet author supplies three things: a signer (where the key lives), a network (numbers to
// fill in, and submission), and the review screen. The encoding, the sign-in text, the refusals and the checks on
// what came back are done here, once, for every EVM chain.
//
// The network adapter is untrusted (it talks to a server somebody else runs): it supplies a few numbers, those are
// bounded, and nothing it returns is passed on to the site as fact.

import { ByowError, safeText } from "../protocol.js";
import { assertOwnSignIn, signInText } from "../signin.js";
import type { HandlerSet } from "../wallet/combine.js";
import { assertWanted, failure, type Handler, type HandlerContext } from "../wallet/core.js";
import { messageRows, problemRow, withNetwork, type Review, type Row } from "../wallet/review.js";
import { checksumAddress, decodeTx, fromHex, hashMessage, isHex, keccak, parseQuantity, recoverAddress, sameAddress, signedTx, toHex, unsignedTx, utf8, type FullTx } from "./encoding.js";
import {
  EVM_ACCOUNT_NAME,
  EVM_CHAINS,
  EVM_CONNECT,
  EVM_FAMILY,
  EVM_SEND,
  EVM_SIGN_MESSAGE,
  EVM_SIGN_TYPED_DATA,
  evmChainId,
  evmChainName,
  evmCoin,
  validateConnectParams,
  validateMessageParams,
  validateSendParams,
  validateTypedDataParams,
  type EvmConnectResult,
  type EvmSendResult,
  type EvmSignatureResult,
  type EvmTx,
} from "./profile.js";
import { hashTypedData, type TypedData } from "./typed-data.js";

/** What the 32 bytes are, for a signer that shows or rebuilds them itself (a hardware device). A signer that holds a key can ignore it. */
export type EvmSigning =
  | { kind: "transaction"; chain: string; /** The unsigned transaction, as it is hashed. */ unsigned: string; tx: FullTx }
  | { kind: "message"; chain: string; message: Uint8Array }
  | { kind: "typed data"; chain: string; typedData: TypedData };

export interface EvmSigner {
  /** CAIP-2 chains this signer will act on, e.g. ["eip155:1440000"]. */
  chains: string[];
  /** The account on this chain. `contract: true` for a smart account, whose signatures only its contract can check. */
  getAccount(chain: string): Promise<{ address: string; contract?: boolean }>;
  /** Sign 32 bytes with the account's key: 65 bytes of 0x-prefixed hex (r, s, v). The kit made the hash, and checks the answer. */
  sign(hash: Uint8Array, what: EvmSigning): Promise<string>;
  /** A smart account sends through its own machinery (ERC-4337, a relayer). Resolve the hash of the transaction that carried it. */
  send?(chain: string, tx: EvmTx): Promise<{ hash: string }>;
}

/** The only things a network adapter may supply. It is shown what the site asked for, to work out the gas, and can change none of it. */
export interface EvmFill {
  nonce: bigint;
  gas: bigint;
  /** On a chain with EIP-1559 fees... */
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  /** ...or on one without them. */
  gasPrice?: bigint;
}
export interface EvmNetwork {
  fill(chain: string, tx: EvmTx & { from: string }): Promise<EvmFill>;
  /** Hand a signed transaction to the network. `accepted` is whether a node took it. Leave this out and the site submits. */
  submit?(chain: string, raw: string): Promise<{ accepted: boolean }>;
  /** A token's name for its unit and how many decimals it has, as its contract claims them. Only for showing an amount. */
  token?(chain: string, address: string): Promise<{ symbol: string; decimals: number } | null>;
}

export interface EvmWalletOptions {
  signer: EvmSigner;
  network: EvmNetwork;
  review: Review;
  /** Explain a transaction better than the default does. Return rows, or undefined to fall back. Throw unsupported_tx to refuse. */
  describe?: (tx: EvmTx, chain: string) => Row[] | undefined;
  /** Refuse to sign above this total fee, in wei, whoever chose it. Default: the chain's feeCeiling, or one whole coin. */
  maxFee?: bigint | ((chain: string) => bigint);
  /** Injected for tests. */
  now?: () => number;
}

const COIN = 10n ** 18n;
const unsupported = (why: string): never => {
  throw new ByowError("unsupported_tx", why);
};

// ---------------------------------------------------------------------------------------------
// What the user reads

/** 1500000, 6 decimals -> "1.5". Exact: no floating point. */
export function formatUnits(amount: bigint, decimals: number): string {
  const digits = amount.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return BigInt(whole).toLocaleString("en-US") + (frac ? "." + frac : "");
}
export const formatCoin = (wei: bigint, chain: string): string => `${formatUnits(wei, 18)} ${evmCoin(chain)}`;

/** Fields this wallet can show. A field outside this list is refused, not ignored: the site meant something by it. */
const SHOWN = new Set(["to", "value", "data", "gas", "gasPrice", "maxFeePerGas", "maxPriorityFeePerGas", "nonce", "type", "accessList", "from", "chainId"]);

function onlyKnown(tx: EvmTx): void {
  for (const k of Object.keys(tx)) if (!SHOWN.has(k)) unsupported(`tx.${k.slice(0, 40)} is not something this wallet can show you`);
}

const TRANSFER = "0xa9059cbb"; // transfer(address,uint256)
const APPROVE = "0x095ea7b3"; // approve(address,uint256)

/** The address and the amount of an ERC-20 transfer or approve, when the data is exactly that. */
function tokenCall(data: string, selector: string): { who: string; amount: bigint } | null {
  if (data.length !== 2 + 8 + 128 || data.slice(0, 10).toLowerCase() !== selector || !/^0{24}$/.test(data.slice(10, 34))) return null;
  return { who: checksumAddress("0x" + data.slice(34, 74)), amount: BigInt("0x" + data.slice(74)) };
}

type Token = { symbol: string; decimals: number } | null;

/**
 * The default review of a transaction: payments and token transfers in words, and anything else field by field, with the
 * plain statement that the wallet cannot tell what it does. Nothing the site sent is left out.
 */
export function describeTx(tx: EvmTx, chain: string, token: Token = null): Row[] {
  onlyKnown(tx);
  const value = parseQuantity(tx.value) ?? 0n;
  const data = tx.data ?? "0x";
  const rows: Row[] = [];
  const row = (label: string, v: string, warn?: string) => void rows.push({ label, value: v, ...(warn ? { warn } : {}) });
  const units = (amount: bigint) => (token ? `${formatUnits(amount, token.decimals)} ${token.symbol}` : `${amount} of its smallest units`);
  const claimed = token ? "The contract chose this name and number of decimals. Check its address." : "This wallet could not read the token's name or decimals.";

  const transfer = tx.to === undefined ? null : tokenCall(data, TRANSFER);
  const approve = tx.to === undefined ? null : tokenCall(data, APPROVE);
  if (tx.to === undefined) {
    row("Action", "Create a contract", "This puts new code on the chain from your account.");
    row("Code", data);
  } else if (data === "0x") {
    row("Action", "Send a payment");
    row("To", checksumAddress(tx.to));
    row("Amount", formatCoin(value, chain));
  } else if (transfer) {
    row("Action", "Send a token");
    row("To", transfer.who);
    row("Amount", units(transfer.amount), claimed);
    row("Token contract", checksumAddress(tx.to));
  } else if (approve) {
    row("Action", "Let someone spend a token of yours", "They can take up to this amount at any time, without asking again.");
    row("Spender", approve.who);
    // Anything from 2^255 up is what sites send for "everything, for ever".
    if (approve.amount >= 1n << 255n) row("Amount", "Unlimited", "This is all of this token you have, and all you will ever have.");
    else row("Amount", units(approve.amount), claimed);
    row("Token contract", checksumAddress(tx.to));
  } else {
    row("Action", "Call a contract", "This wallet cannot tell you what this call does. Approve it only if you trust the site.");
    row("Contract", checksumAddress(tx.to));
    row("Data", data);
  }
  // Coins can ride along with any call.
  if (data !== "0x" && (value > 0n || tx.to === undefined)) row("Amount sent with it", formatCoin(value, chain));
  if (tx.accessList?.length) row("Access list", JSON.stringify(tx.accessList));
  if (tx.nonce !== undefined) row("Transaction number", String(parseQuantity(tx.nonce)), "The site chose this. It can replace a transaction of yours that is still waiting.");
  row("Network", evmChainName(chain));
  return rows;
}

/** Every value the signature covers, and nothing that only happens to be in the object. */
export function describeTypedData(td: TypedData, chain: string): Row[] {
  const rows: Row[] = [{ label: "Action", value: `Sign "${td.primaryType}" data`, ...(td.domain.verifyingContract === undefined ? {} : { warn: "A contract can act on this signature, which may move your tokens, without asking you again." }) }];
  const text = (v: unknown) => (typeof v === "string" ? messageRows(utf8(v))[0]! : { value: JSON.stringify(v) });
  for (const { name } of td.types.EIP712Domain!) {
    const label = { name: "App (claimed)", version: "App version", chainId: "Network", verifyingContract: "For contract", salt: "Salt" }[name]!;
    if (name === "chainId") rows.push({ label, value: evmChainName(chain) });
    else {
      const r = text(td.domain[name]);
      rows.push({ label, value: r.value, ...("warn" in r && r.warn ? { warn: r.warn } : {}) });
    }
  }
  if (td.domain.chainId === undefined) rows.push({ label: "Network", value: "Any: the message names none" });
  hashTypedData(td, (path, _type, value) => {
    if (rows.length >= 2000) unsupported("This wallet cannot show a message this long."); // an order for eight things is already some five hundred values
    const r = text(value);
    rows.push({ label: path, value: r.value, ...("warn" in r && r.warn ? { warn: r.warn } : {}) });
  });
  return rows;
}

// ---------------------------------------------------------------------------------------------
// Handlers

/** The EVM half of a wallet: `createWalletServer({ info, ...evmHandlers(o) })`, or combine() it with other families. */
export function evmHandlers(o: EvmWalletOptions): HandlerSet {
  const now = o.now ?? Date.now;
  const declined = () => new ByowError("user_rejected", "The user declined.");
  const unprepared = (cause: unknown) => failure("The wallet could not prepare the transaction.", cause);
  const ceiling = (chain: string): bigint => (typeof o.maxFee === "function" ? o.maxFee(chain) : o.maxFee ?? BigInt(EVM_CHAINS[chain]?.feeCeiling ?? 1) * COIN);

  const supported = (chain: string): string => {
    if (!o.signer.chains.includes(chain)) throw new ByowError("unsupported_chain", `${chain} is not supported by this wallet.`, { supported: o.signer.chains });
    return chain;
  };
  const account = async (chain: string) => {
    const a = await o.signer.getAccount(chain);
    return { address: checksumAddress(a.address), contract: a.contract === true };
  };
  const who = (ctx: HandlerContext) => ({ origin: ctx.origin, originProof: ctx.originProof });

  /** Sign, and check the answer before it leaves: a device that signed something else is found here, not by a site or a chain. */
  const sign = async (acct: { address: string; contract: boolean }, hash: Uint8Array, what: EvmSigning): Promise<string> => {
    const signature = await o.signer.sign(hash, what);
    if (!isHex(signature)) throw new Error("the signer returned something that is not hex");
    if (acct.contract) return signature.toLowerCase();
    const bytes = fromHex(signature);
    const signer = recoverAddress(hash, bytes);
    if (signer === null || !sameAddress(signer, acct.address)) throw new Error("the signer signed something else, or with another key");
    if (bytes[64]! < 27) bytes[64] = bytes[64]! + 27; // some devices say 0/1 where everyone else says 27/28
    return toHex(bytes);
  };

  /** The account check comes after approval: before it, a refusal would tell the site which account this wallet does not hold. */
  const assertAccount = (asked: string | undefined, address: string) => {
    if (asked && !sameAddress(asked, address)) throw new ByowError("wrong_account", "The wallet's account is not the one the site asked for.");
  };

  const connect: Handler = async (params, ctx): Promise<EvmConnectResult> => {
    const p = validateConnectParams(params);
    supported(p.chain);
    if (p.challenge !== undefined && ctx.origin === null) throw new ByowError("bad_params", "A sign-in proof needs an origin to be bound to, and this request has none.");
    const acct = await account(p.chain);
    if (!(await o.review.connect({ ...who(ctx), chain: p.chain, network: evmChainName(p.chain), address: acct.address, ...(p.challenge === undefined ? {} : { challenge: p.challenge }) }))) throw declined();
    assertWanted(ctx, now);
    if (p.challenge === undefined) return { address: acct.address };
    // The wallet writes the origin it saw. The site never supplies it, so a proof cannot be collected for use elsewhere.
    const message = signInText({ origin: ctx.origin!, ...(ctx.link ? { link: ctx.link } : {}), blockchain: EVM_ACCOUNT_NAME, address: acct.address, reference: p.chain.slice(EVM_FAMILY.length + 1), challenge: p.challenge, issuedAt: new Date(now()).toISOString() });
    return { address: acct.address, proof: { message, signature: await sign(acct, hashMessage(message), { kind: "message", chain: p.chain, message: utf8(message) }) } };
  };

  const signMessage: Handler = async (params, ctx): Promise<EvmSignatureResult> => {
    const p = validateMessageParams(params);
    supported(p.chain);
    const message = p.message !== undefined ? utf8(p.message) : fromHex(p.data!);
    assertOwnSignIn(new TextDecoder().decode(message), ctx.origin, ctx.link);
    const acct = await account(p.chain);
    if (!(await o.review.sign({ what: "message", ...who(ctx), chain: p.chain, network: evmChainName(p.chain), address: acct.address, ...(p.account ? { askedAccount: p.account } : {}), rows: messageRows(message) }))) throw declined();
    assertWanted(ctx, now);
    assertAccount(p.account, acct.address);
    return { address: acct.address, signature: await sign(acct, hashMessage(message), { kind: "message", chain: p.chain, message }) };
  };

  const signTypedData: Handler = async (params, ctx): Promise<EvmSignatureResult> => {
    const p = validateTypedDataParams(params);
    supported(p.chain);
    const rows = describeTypedData(p.typedData, p.chain);
    const acct = await account(p.chain);
    if (!(await o.review.sign({ what: "typed data", ...who(ctx), chain: p.chain, network: evmChainName(p.chain), address: acct.address, ...(p.account ? { askedAccount: p.account } : {}), rows }))) throw declined();
    assertWanted(ctx, now);
    assertAccount(p.account, acct.address);
    return { address: acct.address, signature: await sign(acct, hashTypedData(p.typedData), { kind: "typed data", chain: p.chain, typedData: p.typedData }) };
  };

  /** A token's claims about itself, held to something that fits on a line. */
  const token = async (chain: string, tx: EvmTx): Promise<Token> => {
    if (tx.to === undefined || !(tokenCall(tx.data ?? "0x", TRANSFER) || tokenCall(tx.data ?? "0x", APPROVE))) return null;
    const t = await o.network.token?.(chain, tx.to).catch(() => null);
    const symbol = typeof t?.symbol === "string" ? safeText(t.symbol, 12) : "";
    return t && symbol && Number.isInteger(t.decimals) && t.decimals >= 0 && t.decimals <= 36 ? { symbol, decimals: t.decimals } : null;
  };

  /** What the site's own fields already rule out, before anybody is asked anything. */
  const refuseOutright = (chain: string, tx: EvmTx): void => {
    onlyKnown(tx); // whatever `describe` makes of it: a field this kit does not know would be left out of what is signed
    const set = (k: keyof EvmTx) => parseQuantity(tx[k]);
    if ((set("type") ?? 0n) > 2n) unsupported("This wallet does not sign that type of transaction.");
    const [most, tip] = [set("gasPrice") ?? set("maxFeePerGas"), set("maxPriorityFeePerGas")];
    if (most !== null && tip !== null && tip > most) unsupported("The priority fee is above the maximum fee.");
    if (most !== null && (set("gas") ?? 21_000n) * most > ceiling(chain)) unsupported("The fee is above what this wallet will sign.");
  };

  /** The site's fields as they are, and the rest from the network, each one checked and taken by name. */
  const complete = async (chain: string, tx: EvmTx, from: string): Promise<FullTx> => {
    const set = (k: keyof EvmTx) => parseQuantity(tx[k]) ?? undefined;
    const type = set("type");
    const fixedFee = set("gasPrice") ?? set("maxFeePerGas");
    let fill: Partial<EvmFill> = {};
    if (set("nonce") === undefined || set("gas") === undefined || fixedFee === undefined || (set("gasPrice") === undefined && set("maxPriorityFeePerGas") === undefined)) {
      fill = await o.network.fill(chain, { ...tx, from });
    }
    const num = (v: unknown, max: bigint): bigint => {
      if (typeof v !== "bigint" || v < 0n || v > max) throw new Error("the network adapter left out a number, or supplied one that cannot be right");
      return v;
    };
    const nonce = num(set("nonce") ?? fill.nonce, (1n << 64n) - 2n); // EIP-2681
    const gas = num(set("gas") ?? fill.gas, 1n << 40n);
    const base = { chainId: evmChainId(chain), nonce, gas, to: tx.to === undefined ? null : tx.to, value: set("value") ?? 0n, data: (tx.data ?? "0x").toLowerCase(), accessList: tx.accessList ?? [] };
    // 1559 unless the site chose the older kind, or the network has no such fees.
    const old = set("gasPrice") !== undefined || type === 0n || type === 1n || (type === undefined && set("maxFeePerGas") === undefined && set("maxPriorityFeePerGas") === undefined && fill.maxFeePerGas === undefined);
    if (old) return { ...base, type: type === 1n || tx.accessList?.length ? 1 : 0, gasPrice: num(set("gasPrice") ?? fill.gasPrice ?? fill.maxFeePerGas, 1n << 128n) };
    let maxFeePerGas = num(set("maxFeePerGas") ?? fill.maxFeePerGas, 1n << 128n);
    let tip = num(set("maxPriorityFeePerGas") ?? fill.maxPriorityFeePerGas, 1n << 128n);
    // The network's maximum has room for its own tip. When the site chose another, that is the one there has to be room for.
    if (set("maxFeePerGas") === undefined && set("maxPriorityFeePerGas") !== undefined) maxFeePerGas = num(maxFeePerGas - num(fill.maxPriorityFeePerGas, maxFeePerGas) + tip, 1n << 128n);
    if (tip > maxFeePerGas) {
      if (set("maxPriorityFeePerGas") === undefined) tip = maxFeePerGas;
    }
    return { ...base, type: 2, maxFeePerGas, maxPriorityFeePerGas: tip };
  };

  const send: Handler = async (params, ctx): Promise<EvmSendResult> => {
    const p = validateSendParams(params);
    supported(p.chain);
    refuseOutright(p.chain, p.tx);
    const rows = withNetwork(o.describe?.(p.tx, p.chain) ?? describeTx(p.tx, p.chain, await token(p.chain, p.tx)), evmChainName(p.chain));
    const acct = await account(p.chain);
    if (acct.contract && !o.signer.send) unsupported("This wallet's account cannot send transactions.");

    // Whatever goes wrong from here on can depend on the account (a node works out the gas as if it had sent this), so the user hears it
    // first: see problemRow.
    let full: FullTx | null = null;
    let problem: ByowError | null = null;
    if (!acct.contract) {
      try {
        full = await complete(p.chain, p.tx, acct.address);
      } catch (e) {
        problem = unprepared(e);
      }
    }
    const maxCost = full ? full.gas * (full.gasPrice ?? full.maxFeePerGas!) : 0n;
    if (maxCost > ceiling(p.chain)) problem = new ByowError("unsupported_tx", "The fee is above what this wallet will sign.");
    const why = full ? "The fee is above what this wallet pays." : "The network says that this would fail (too little money, for one), or it did not answer.";
    const approved = await o.review.sign({
      what: "transaction",
      ...who(ctx),
      chain: p.chain,
      network: evmChainName(p.chain),
      address: acct.address,
      ...(p.account ? { askedAccount: p.account } : {}),
      rows: problem ? [problemRow(why), ...rows] : rows,
      ...(full ? { fee: `up to ${formatCoin(maxCost, p.chain)}${EVM_CHAINS[p.chain]?.dataFee ? ", and this network's data fee on top" : ""}` } : {}),
      submit: acct.contract || !!o.network.submit,
    });
    if (!approved) throw declined();
    assertWanted(ctx, now);
    assertAccount(p.account, acct.address);
    if (problem) throw problem;

    if (!full) {
      ctx.signed?.(); // from here on it may be sent, and only the signer will know as what
      const { hash } = await o.signer.send!(p.chain, p.tx);
      if (!isHex(hash) || hash.length !== 66) throw new Error("the signer returned something that is not a hash");
      return { hash: hash.toLowerCase(), submitted: true };
    }
    const unsigned = unsignedTx(full);
    const signature = await sign(acct, keccak(unsigned), { kind: "transaction", chain: p.chain, unsigned: toHex(unsigned), tx: full });
    const raw = toHex(signedTx(full, fromHex(signature)));
    const result: EvmSendResult = { hash: decodeTx(fromHex(raw)).hash, submitted: false, raw }; // decoding re-reads what will be sent, strictly
    if (!o.network.submit) return result;
    // The signed transaction goes back to the site whatever happens next: the same bytes are the same transaction, so
    // submitting them again is harmless, and only the chain says whether it landed.
    ctx.signed?.(result);
    try {
      result.submitted = (await o.network.submit(p.chain, raw)).accepted === true;
    } catch {
      /* submitted stays false: the site has the transaction */
    }
    return result;
  };

  return {
    chains: o.signer.chains,
    handlers: { [EVM_CONNECT]: connect, [EVM_SIGN_MESSAGE]: signMessage, [EVM_SIGN_TYPED_DATA]: signTypedData, [EVM_SEND]: send },
    transactions: { [EVM_FAMILY]: "*" },
  };
}
