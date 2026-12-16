// Any BYOW wallet as an EIP-1193 provider: the one interface every EVM library already takes. Hand it to viem
// (`custom(provider)`), ethers (`new BrowserProvider(provider)`) or wagmi (a connector's provider), and an app written for
// injected wallets works with wallets it has never heard of.
//
// What needs the user goes to the wallet, and everything else goes to the `rpc` you name: a BYOW wallet is asked for
// signatures, never for chain data.

import { ByowError, type ErrorCode } from "../protocol.js";
import type { ByowWallet } from "../site/wallet.js";
import { checksumAddress, fromHex, isAddress, isHex, looseInteger, sameAddress, toQuantity } from "./encoding.js";
import { EVM_CONNECT, EVM_SEND, EVM_SIGN_MESSAGE, EVM_SIGN_TYPED_DATA, evmChainId, type TypedDataInput } from "./profile.js";
import { RpcError, rpcFor, sendRaw, type Rpc } from "./rpc.js";

export interface Eip1193Request {
  readonly method: string;
  readonly params?: unknown;
}
type Listener = (...args: any[]) => void;
export interface Eip1193Provider {
  request(args: Eip1193Request): Promise<any>;
  on(event: string, listener: Listener): Eip1193Provider;
  removeListener(event: string, listener: Listener): Eip1193Provider;
}

export class ProviderRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "ProviderRpcError";
  }
}

/**
 * Only a person's "no" is 4001: libraries replace the text of a 4001 with "User rejected the request", so a blocked popup
 * or a timeout reported that way would turn a transaction that may well have been sent into a refusal (SPEC 3).
 */
const CODES: Partial<Record<ErrorCode, number>> = {
  user_rejected: 4001,
  site_not_allowed: 4100,
  wrong_account: 4100,
  unsupported_method: 4200,
  unsupported_tx: 4200,
  unsupported_chain: 4901,
  bad_params: -32602,
  bad_request: -32600,
  timeout: -32002,
  popup_blocked: -32002,
  busy: -32002,
  expired: -32002,
};

function asProviderError(e: unknown): ProviderRpcError {
  if (e instanceof ProviderRpcError) return e;
  if (e instanceof ByowError) return new ProviderRpcError(CODES[e.code] ?? -32603, e.message, { byow: e.code, ...(e.data === undefined ? {} : { detail: e.data }) });
  if (e instanceof RpcError) return new ProviderRpcError(e.code ?? -32603, e.message, e.data);
  // A client's own error (viem, ethers) keeps its code: a library upstream may be looking for it.
  const { code, message, data } = (typeof e === "object" && e !== null ? e : {}) as { code?: unknown; message?: unknown; data?: unknown };
  return new ProviderRpcError(typeof code === "number" ? code : -32603, typeof message === "string" ? message : "the request failed", data);
}

export interface Eip1193Options {
  /** The chains this app works with, and where to read each one: `{ "eip155:1440000": "https://rpc.xrplevm.org" }`. The first is the starting chain. */
  chains: Readonly<Record<string, Rpc>>;
  /** The account you remember from last time, so that a returning visitor is not asked again. Nothing here has proven it. */
  account?: string;
}

/** Text when the bytes are text, so the wallet shows words. Either form signs the same bytes. */
function messageParams(data: unknown): { message: string } | { data: string } {
  if (typeof data !== "string") throw new ProviderRpcError(-32602, "personal_sign needs a message");
  if (!isHex(data)) return { message: data };
  try {
    return { message: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fromHex(data)) };
  } catch {
    return { data };
  }
}

/** A transaction as other people's software writes it: `gasLimit` for `gas`, and numbers with zeros in front. */
function ordinary(tx: Record<string, unknown>): Record<string, unknown> {
  const { gasLimit, ...rest } = tx;
  const out: Record<string, unknown> = gasLimit === undefined || rest.gas !== undefined ? rest : { ...rest, gas: gasLimit };
  for (const k of ["value", "gas", "gasPrice", "maxFeePerGas", "maxPriorityFeePerGas", "nonce", "type", "chainId"]) {
    const n = looseInteger(out[k]);
    if (n !== null) out[k] = toQuantity(n);
  }
  return out;
}

/**
 * `wallet` must have an EVM profile registered (evmVerified is the one to use). Requests that need the user open the wallet, so
 * they need a click like any other BYOW request.
 */
export function eip1193Provider(wallet: ByowWallet, o: Eip1193Options): Eip1193Provider {
  const chains = Object.keys(o.chains);
  if (chains.length === 0) throw new TypeError("eip1193Provider needs at least one chain");
  let chain = chains[0]!;
  let account: string | null = isAddress(o.account) ? checksumAddress(o.account) : null;
  /** The chains the connected wallet said it has. null when it has not been asked. */
  let walletChains: readonly string[] | null = null;
  const listeners = new Map<string, Set<Listener>>();
  const emit = (event: string, ...args: unknown[]) => listeners.get(event)?.forEach((l) => l(...args));
  const hexId = (c: string) => toQuantity(evmChainId(c));

  const setAccount = (address: string | null) => {
    if (address === account) return;
    const first = account === null;
    account = address;
    if (first && address) emit("connect", { chainId: hexId(chain) });
    emit("accountsChanged", address ? [address] : []);
  };
  const moveTo = (next: string) => {
    if (next === chain) return;
    chain = next;
    emit("chainChanged", hexId(chain));
  };
  const connected = (asked: unknown): string => {
    if (!account) throw new ProviderRpcError(4100, "Not connected: ask for eth_requestAccounts first.");
    if (asked !== undefined && (!isAddress(asked) || !sameAddress(asked, account))) throw new ProviderRpcError(4100, "That account is not the connected one.");
    return account;
  };
  const chainOf = (id: unknown): string => {
    const n = looseInteger(id);
    const found = chains.find((c) => evmChainId(c) === n);
    if (!found) throw new ProviderRpcError(4902, "This app does not work with that chain.");
    return found;
  };

  /** Nothing here may await before wallet.request: that call opens a window, and it has to happen inside the click. */
  const handle = (method: string, params: unknown[]): Promise<unknown> | unknown => {
    switch (method) {
      case "eth_chainId":
        return hexId(chain);
      case "net_version":
        return String(evmChainId(chain));
      case "eth_accounts":
        return account ? [account] : [];
      case "eth_coinbase":
        return account;
      case "eth_requestAccounts":
        if (account) return [account];
        // The app's current chain first, and if the wallet does not have it, another of the app's.
        return wallet.connect({ chains: [chain, ...chains.filter((c) => c !== chain)] }).then((r) => {
          walletChains = wallet.lastInfo?.manifest?.chains ?? null;
          moveTo(r.chain);
          setAccount(r.address);
          return [r.address];
        });
      case "wallet_revokePermissions":
        setAccount(null);
        walletChains = null;
        return null;
      case "wallet_switchEthereumChain": {
        const next = chainOf((params[0] as { chainId?: unknown } | undefined)?.chainId);
        if (walletChains && !walletChains.includes(next)) throw new ProviderRpcError(4901, "The connected wallet does not have that chain.");
        moveTo(next);
        return null;
      }
      case "wallet_addEthereumChain":
        chainOf((params[0] as { chainId?: unknown } | undefined)?.chainId); // nothing to add: the wallet is told the chain in every request
        return null;
      case "personal_sign": {
        // The order is (message, account). Some apps send (account, message), and wallets have always put up with it.
        const swapped = isAddress(params[0]) && !isAddress(params[1]);
        const [data, from] = swapped ? [params[1], params[0]] : params;
        return wallet.request(EVM_SIGN_MESSAGE, { chain, account: connected(from), ...messageParams(data) }).then((r) => r.signature);
      }
      case "eth_signTypedData_v4":
        return wallet.request(EVM_SIGN_TYPED_DATA, { chain, account: connected(params[0]), typedData: params[1] as TypedDataInput }).then((r) => r.signature);
      case "eth_sendTransaction": {
        const tx = ordinary((params[0] ?? {}) as Record<string, unknown>);
        const from = connected(tx.from);
        const on = tx.chainId === undefined || tx.chainId === null ? chain : chainOf(tx.chainId);
        return wallet.request(EVM_SEND, { chain: on, account: from, tx: Object.fromEntries(Object.entries(tx).filter(([, v]) => v !== undefined && v !== null)) }).then(async (r) => {
          // A wallet that could not submit hands the signed transaction back for the site to submit.
          if (!r.submitted) await sendRaw(rpcFor(o.chains, on)!, r.raw!);
          return r.hash;
        });
      }
      default:
        // Anything else that signs, or manages a wallet, is not something to pass on to a node.
        // -32601 and not 4200: on that answer a library goes back to what it was doing, with the error it had.
        if (/^(wallet_|eth_sign|personal_)/.test(method)) throw new ProviderRpcError(-32601, `${method} is not supported.`);
        return rpcFor(o.chains, chain)!(method, params);
    }
  };

  const provider: Eip1193Provider = {
    request({ method, params }) {
      try {
        return Promise.resolve(handle(method, Array.isArray(params) ? params : params === undefined ? [] : [params])).catch((e: unknown) => {
          throw asProviderError(e);
        });
      } catch (e) {
        return Promise.reject(asProviderError(e));
      }
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
      return provider;
    },
    removeListener(event, listener) {
      listeners.get(event)?.delete(listener);
      return provider;
    },
  };
  return provider;
}
