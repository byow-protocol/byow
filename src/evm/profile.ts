// The EVM profile: what BYOW means for the chains eip155:<chain id>. Every EVM chain is the same profile with another
// number: Ethereum, the XRPL EVM, Flare, any L2, and a chain that started yesterday. Shared by site and wallet.
//
// eip155_connect shares an address, with a Sign-In with Ethereum (ERC-4361) proof when the site sends a nonce. The other
// three are the wallet calls every EVM developer knows, under their EIP-1193 names, with the arguments named instead of
// counted: personal_sign, eth_signTypedData_v4 and eth_sendTransaction.

import { ByowError, isPlainObject, type Profile } from "../protocol.js";
import { TEXT_CHALLENGE_RE } from "../signin.js";
import { MAX_UINT256, checksumAddress, isAddress, isHex, parseQuantity, sameAddress, toHex, toQuantity, word } from "./encoding.js";
import { hashTypedData, parseTypedData, typedDataChainId, type TypedData, type TypedDataField } from "./typed-data.js";

export { checksumAddress, hashMessage, isAddress } from "./encoding.js";
export { hashTypedData, parseTypedData, type TypedData, type TypedDataField } from "./typed-data.js";

export const EVM_FAMILY = "eip155";
export const EVM_CONNECT = "eip155_connect";
export const EVM_SIGN_MESSAGE = "personal_sign";
export const EVM_SIGN_TYPED_DATA = "eth_signTypedData_v4";
export const EVM_SEND = "eth_sendTransaction";
/** What the sign-in text calls these accounts, on every EVM chain: ERC-4361 fixes the word. */
export const EVM_ACCOUNT_NAME = "Ethereum";

export interface EvmChain {
  name: string;
  /** What gas is paid in. Every EVM chain counts it in units of 10^-18. */
  coin: string;
  /** A public endpoint the chain's own operator publishes. Only where a wallet is likely not to know the chain. */
  rpc?: string;
  explorer?: string;
  /** A transaction fee this wallet kit will not go above by default, in whole coins. Default 1. */
  feeCeiling?: number;
  /** A rollup of the OP Stack charges for the data it posts to Ethereum on top of gas, an amount no transaction can cap. */
  dataFee?: true;
}

/**
 * Names for chains people meet, so a screen can say "Flare" and "FLR". It is not a list of supported chains: any
 * eip155 id works, and one that is not here is shown by its number.
 */
export const EVM_CHAINS: Readonly<Record<string, EvmChain>> = {
  "eip155:1": { name: "Ethereum", coin: "ETH" },
  "eip155:10": { name: "OP Mainnet", coin: "ETH", dataFee: true },
  "eip155:56": { name: "BNB Smart Chain", coin: "BNB" },
  "eip155:137": { name: "Polygon", coin: "POL", feeCeiling: 50 },
  "eip155:8453": { name: "Base", coin: "ETH", dataFee: true },
  "eip155:42161": { name: "Arbitrum One", coin: "ETH" },
  "eip155:43114": { name: "Avalanche C-Chain", coin: "AVAX" },
  "eip155:11155111": { name: "Sepolia (Ethereum testnet)", coin: "ETH" },
  "eip155:1440000": { name: "XRPL EVM", coin: "XRP", rpc: "https://rpc.xrplevm.org", explorer: "https://explorer.xrplevm.org" },
  "eip155:1449000": { name: "XRPL EVM Testnet", coin: "XRP", rpc: "https://rpc.testnet.xrplevm.org", explorer: "https://explorer.testnet.xrplevm.org" },
  "eip155:14": { name: "Flare", coin: "FLR", rpc: "https://flare-api.flare.network/ext/C/rpc", explorer: "https://flare-explorer.flare.network", feeCeiling: 100 },
  "eip155:114": { name: "Flare Testnet Coston2", coin: "C2FLR", rpc: "https://coston2-api.flare.network/ext/C/rpc", explorer: "https://coston2-explorer.flare.network", feeCeiling: 100 },
  "eip155:19": { name: "Songbird", coin: "SGB", rpc: "https://songbird-api.flare.network/ext/C/rpc", explorer: "https://songbird-explorer.flare.network", feeCeiling: 100 },
  "eip155:16": { name: "Songbird Testnet Coston", coin: "CFLR", rpc: "https://coston-api.flare.network/ext/C/rpc", explorer: "https://coston-explorer.flare.network", feeCeiling: 100 },
};

export const evmChainName = (chain: string): string => EVM_CHAINS[chain]?.name ?? `EVM chain ${chain.slice(EVM_FAMILY.length + 1)}`;
export const evmCoin = (chain: string): string => EVM_CHAINS[chain]?.coin ?? "of the chain's coin";

/** The chain's number. Larger than a JavaScript number can hold is allowed (EIP-2294), so a bigint. */
export const evmChainId = (chain: string): bigint => BigInt(chain.slice(EVM_FAMILY.length + 1));

// ---------------------------------------------------------------------------------------------
// Params

/** The fields of a transaction a site may send. All optional: the wallet fills what is absent (SPEC 5.8). */
export interface EvmTx {
  /** Absent creates a contract. */
  to?: string;
  value?: string;
  data?: string;
  gas?: string;
  gasPrice?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  nonce?: string;
  type?: string;
  accessList?: { address: string; storageKeys: string[] }[];
  /** The account to send from: the same as params.account. */
  from?: string;
  chainId?: string;
}

export interface EvmConnectParams {
  chain: string;
  challenge?: string;
}
export interface EvmProof {
  /** The ERC-4361 text. */
  message: string;
  signature: string;
}
export interface EvmConnectResult {
  address: string;
  /** Present when a challenge was sent. Verify it; until then the address is a claim. */
  proof?: EvmProof;
}

export interface EvmMessageParams {
  chain: string;
  /** Text, signed as its UTF-8 bytes. Exactly one of message and data. */
  message?: string;
  /** Bytes, as 0x-prefixed hex. */
  data?: string;
  account?: string;
}
export interface EvmTypedDataParams {
  chain: string;
  typedData: TypedData;
  account?: string;
}
export interface EvmSignatureResult {
  /** The account that signed. */
  address: string;
  signature: string;
}

export interface EvmSendParams {
  chain: string;
  tx: EvmTx;
  account?: string;
}
export interface EvmSendResult {
  hash: string;
  /** Whether the wallet handed it to the network. Not whether it succeeded: only the chain says that. */
  submitted: boolean;
  /** The signed transaction. Absent when the account is a contract, which signs nothing of its own. */
  raw?: string;
  /** Set by evmVerified: true when `raw` was checked against what you asked for. Without it the hash is only a claim. */
  verified?: boolean;
}

const badParams = (why: string): never => {
  throw new ByowError("bad_params", why);
};

const CHAIN_RE = /^eip155:[1-9]\d{0,18}$/;
const QUANTITIES = ["value", "gas", "gasPrice", "maxFeePerGas", "maxPriorityFeePerGas", "nonce", "type", "chainId"] as const;

function evmChain(chain: unknown): string {
  if (typeof chain !== "string" || !CHAIN_RE.test(chain)) badParams("params.chain must be an EVM chain id such as eip155:1");
  return chain as string;
}
function evmAccount(account: unknown, name: string): string | undefined {
  if (account === undefined) return undefined;
  if (!isAddress(account)) badParams(`${name} must be an address, with a correct checksum if it has one`);
  return checksumAddress(account as string);
}

export function validateConnectParams(params: unknown): EvmConnectParams {
  if (!isPlainObject(params)) return badParams("params must be an object { chain, challenge? }");
  const chain = evmChain(params.chain);
  const { challenge } = params;
  if (challenge !== undefined && (typeof challenge !== "string" || !TEXT_CHALLENGE_RE.test(challenge))) badParams("params.challenge must be 8-128 letters and digits (Sign-In with Ethereum allows nothing else)");
  return { chain, ...(challenge === undefined ? {} : { challenge: challenge as string }) };
}

export function validateMessageParams(params: unknown): EvmMessageParams {
  if (!isPlainObject(params)) return badParams("params must be an object { chain, message or data, account? }");
  const chain = evmChain(params.chain);
  const { message, data } = params;
  if ((message === undefined) === (data === undefined)) badParams("give exactly one of params.message (text) and params.data (0x-prefixed hex)");
  if (message !== undefined && typeof message !== "string") badParams("params.message must be text");
  if (data !== undefined && !isHex(data)) badParams("params.data must be 0x-prefixed hex");
  const account = evmAccount(params.account, "params.account");
  return { chain, ...(message === undefined ? { data: data as string } : { message: message as string }), ...(account ? { account } : {}) };
}

export function validateTypedDataParams(params: unknown): EvmTypedDataParams {
  if (!isPlainObject(params)) return badParams("params must be an object { chain, typedData, account? }");
  const chain = evmChain(params.chain);
  const typedData = parseTypedData(params.typedData);
  hashTypedData(typedData); // every value has to fit its type
  const bound = typedDataChainId(typedData);
  if (bound !== null && bound !== evmChainId(chain)) badParams(`typedData.domain.chainId is ${bound}, and the request is for ${chain}`);
  const account = evmAccount(params.account, "params.account");
  return { chain, typedData, ...(account ? { account } : {}) };
}

/**
 * Structure only, except for one rule: what a transaction MEANS is the wallet's to judge, so a field this profile has never
 * heard of is left for the wallet to refuse. It must not be dropped on the way.
 */
export function validateSendParams(params: unknown): EvmSendParams {
  if (!isPlainObject(params)) return badParams("params must be an object { chain, tx, account? }");
  const chain = evmChain(params.chain);
  const { tx } = params;
  if (!isPlainObject(tx)) return badParams("params.tx must be an object { to, value?, data?, ... }");
  if (tx.to !== undefined && !isAddress(tx.to)) badParams("tx.to must be an address, with a correct checksum if it has one");
  if (tx.data !== undefined && !isHex(tx.data)) badParams("tx.data must be 0x-prefixed hex");
  if (tx.to === undefined && (tx.data === undefined || tx.data === "0x")) badParams("tx needs a to address, or data to create a contract with");
  if (tx.input !== undefined) badParams("use tx.data, not tx.input");
  for (const k of QUANTITIES) if (tx[k] !== undefined && parseQuantity(tx[k]) === null) badParams(`tx.${k} must be a 0x-prefixed hex number with no leading zeros`);
  const newFees = tx.maxFeePerGas !== undefined || tx.maxPriorityFeePerGas !== undefined;
  if (tx.gasPrice !== undefined && newFees) badParams("tx sets gasPrice and maxFeePerGas: they belong to different kinds of transaction");
  if (tx.accessList !== undefined) {
    const ok = Array.isArray(tx.accessList) && tx.accessList.every((e) => isPlainObject(e) && isAddress(e.address) && Array.isArray(e.storageKeys) && e.storageKeys.every((k) => isHex(k) && k.length === 66));
    if (!ok) badParams("tx.accessList must be a list of { address, storageKeys }");
  }
  // A type that its own fields contradict cannot be signed as it was sent.
  const type = parseQuantity(tx.type);
  if (type === 0n || type === 1n ? newFees || (type === 0n && (tx.accessList as unknown[] | undefined)?.length) : type === 2n && tx.gasPrice !== undefined) badParams(`tx.type is ${type}, and tx has fields that kind of transaction does not`);
  if (tx.chainId !== undefined && parseQuantity(tx.chainId) !== evmChainId(chain)) badParams(`tx.chainId is not ${chain}`);
  const account = evmAccount(params.account, "params.account");
  const from = evmAccount(tx.from, "tx.from");
  if (account && from && !sameAddress(account, from)) badParams("params.account and tx.from name different accounts");
  const sendAs = account ?? from;
  return { chain, tx: tx as EvmTx, ...(sendAs ? { account: sendAs } : {}) };
}

// ---------------------------------------------------------------------------------------------
// What a developer writes, as what travels: bigints become hex (in a transaction) or decimal text (in typed data).

const quantity = (v: unknown, name: string): unknown => {
  if (typeof v === "number" && !Number.isInteger(v)) return badParams(`tx.${name} is a whole number of the smallest unit (1 coin is 10n ** 18n of value)`);
  if (typeof v === "number" && !Number.isSafeInteger(v)) return badParams(`tx.${name} is too large for a number: use a bigint`);
  if (typeof v !== "bigint" && typeof v !== "number") return v;
  if (v < 0 || BigInt(v) > MAX_UINT256) return badParams(`tx.${name} is out of range`);
  return toQuantity(BigInt(v));
};

const decimals = (v: unknown): unknown => {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map(decimals);
  if (isPlainObject(v) && Object.prototype.toString.call(v) === "[object Object]") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decimals(x)]));
  return v;
};

export function prepareParams(method: string, params: Record<string, unknown>): Record<string, unknown> {
  if (method === EVM_SEND && isPlainObject(params.tx)) {
    const { input, ...tx } = params.tx; // some libraries call data `input`
    if (input !== undefined && tx.data !== undefined && input !== tx.data) badParams("tx.data and tx.input differ");
    if (input !== undefined) tx.data = input;
    for (const k of QUANTITIES) if (tx[k] !== undefined) tx[k] = quantity(tx[k], k);
    return { ...params, tx };
  }
  if (method === EVM_SIGN_TYPED_DATA) {
    let { typedData } = params;
    if (typeof typedData === "string") {
      try {
        typedData = JSON.parse(typedData); // the EIP-1193 form is JSON text
      } catch {
        badParams("typedData is text that is not JSON");
      }
    }
    return { ...params, typedData: decimals(typedData) };
  }
  if (method === EVM_SIGN_MESSAGE && params.data instanceof Uint8Array) return { ...params, data: toHex(params.data) };
  return params;
}

// ---------------------------------------------------------------------------------------------
// Results. Shape only: what a result MEANS is checked by verify.ts.

const bad = (why: string): never => {
  throw new ByowError("invalid_response", `wallet result invalid: ${why}`);
};
/** A contract account's signature can carry the code that will create the contract (ERC-6492), so it is not always 65 bytes. */
const MAX_SIGNATURE_BYTES = 32 * 1024;

const resultAddress = (v: unknown): string => (isAddress(v) ? checksumAddress(v) : bad("address is not an EVM address"));
const resultSignature = (v: unknown): string => (isHex(v, MAX_SIGNATURE_BYTES) && v.length > 2 ? v.toLowerCase() : bad("signature is not 0x-prefixed hex"));

export function parseConnectResult(result: unknown, asked: Record<string, unknown>): EvmConnectResult {
  if (!isPlainObject(result)) return bad("result is not an object");
  const address = resultAddress(result.address);
  const { proof } = result;
  if (proof === undefined) return asked.challenge === undefined ? { address } : bad("a challenge was sent but no proof came back");
  if (!isPlainObject(proof) || typeof proof.message !== "string" || proof.message.length > 4096) return bad("proof must be { message, signature }");
  return { address, proof: { message: proof.message, signature: resultSignature(proof.signature) } };
}

export function parseSignatureResult(result: unknown): EvmSignatureResult {
  if (!isPlainObject(result)) return bad("result is not an object");
  return { address: resultAddress(result.address), signature: resultSignature(result.signature) };
}

export function parseSendResult(result: unknown): EvmSendResult {
  if (!isPlainObject(result)) return bad("result is not an object");
  const { hash, submitted, raw } = result;
  if (!isHex(hash) || hash.length !== 66) return bad("hash is not 32 bytes of hex");
  if (typeof submitted !== "boolean") return bad("submitted must be true or false");
  if (raw !== undefined && (!isHex(raw) || raw.length < 4)) return bad("raw is not 0x-prefixed hex");
  // Neither sent nor returned: the site has nothing it can do anything with.
  if (!submitted && raw === undefined) return bad("the transaction was not submitted and did not come back");
  return { hash: hash.toLowerCase(), submitted, ...(raw === undefined ? {} : { raw: (raw as string).toLowerCase() }) };
}

/** A transaction as a developer writes it: numbers may be bigints. */
export type EvmTxInput = { [K in keyof EvmTx]: K extends (typeof QUANTITIES)[number] ? string | bigint | number : EvmTx[K] };
/** Typed data as a developer writes it: numbers may be bigints, and it may be JSON text. */
export type TypedDataInput = string | { domain: object; types: Readonly<Record<string, readonly TypedDataField[]>>; primaryType: string; message: object };

declare module "../protocol.js" {
  interface Methods {
    eip155_connect: { params: EvmConnectParams; result: EvmConnectResult };
    personal_sign: { params: { chain: string; message?: string; data?: string | Uint8Array; account?: string }; result: EvmSignatureResult };
    eth_signTypedData_v4: { params: { chain: string; typedData: TypedDataInput; account?: string }; result: EvmSignatureResult };
    eth_sendTransaction: { params: { chain: string; tx: EvmTxInput; account?: string }; result: EvmSendResult };
  }
}

export const evm: Profile = {
  family: EVM_FAMILY,
  methods: [EVM_CONNECT, EVM_SIGN_MESSAGE, EVM_SIGN_TYPED_DATA, EVM_SEND],
  connect: EVM_CONNECT,
  prepareParams,

  validateParams(method, params) {
    if (method === EVM_CONNECT) validateConnectParams(params);
    else if (method === EVM_SIGN_MESSAGE) validateMessageParams(params);
    else if (method === EVM_SIGN_TYPED_DATA) validateTypedDataParams(params);
    else validateSendParams(params);
  },

  parseResult(method, result, params) {
    if (method === EVM_CONNECT) return parseConnectResult(result, params);
    if (method === EVM_SEND) return parseSendResult(result);
    return parseSignatureResult(result);
  },
};

// ---------------------------------------------------------------------------------------------
// The one contract call every site needs

const TRANSFER = "0xa9059cbb"; // transfer(address,uint256)

/** The transaction that sends an ERC-20 token. `amount` is in the token's own smallest units. */
export function tokenTransfer(token: string, to: string, amount: bigint): EvmTx {
  if (!isAddress(token) || !isAddress(to)) badParams("token and to must be addresses");
  if (amount < 0n || amount > MAX_UINT256) badParams("amount is out of range");
  return { to: token, data: TRANSFER + toHex(word(BigInt(to))).slice(2) + toHex(word(amount)).slice(2) };
}
