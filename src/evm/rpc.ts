// How a verifier or a wallet asks an EVM chain something: a URL, or whatever client you already have.

import { fromHex, keccak, parseQuantity, toHex } from "./encoding.js";
import { evmChainId } from "./profile.js";

/**
 * An endpoint URL, or any object with an EIP-1193 `request`: a viem client as it is, or for ethers
 * `{ request: ({ method, params }) => provider.send(method, params ?? []) }`.
 */
export type Rpc = string | { request(args: { method: string; params?: any }): Promise<unknown> };

/** One endpoint, one per chain id (`{ "eip155:1440000": url }`), or a function that finds it. */
export type RpcSource = Rpc | Readonly<Record<string, Rpc>> | ((chain: string) => Rpc | undefined);

export type Ask = (method: string, params: unknown[]) => Promise<unknown>;

/** The node answered, and its answer was an error. Anything else that goes wrong is not an answer. */
export class RpcError extends Error {
  constructor(
    readonly code: number | undefined,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 15_000;

function overHttp(url: string): Ask {
  return async (method, params) => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = (await res.json().catch(() => null)) as { result?: unknown; error?: { code?: number; message?: string; data?: unknown } } | null;
    if (body?.error) throw new RpcError(body.error.code, String(body.error.message ?? "the node answered with an error"), body.error.data);
    if (!res.ok || !body || !("result" in body)) throw new Error(`the node did not answer (${res.status})`);
    return body.result;
  };
}

const isClient = (x: unknown): x is Exclude<Rpc, string> => typeof x === "object" && x !== null && typeof (x as { request?: unknown }).request === "function";

/** undefined when there is no endpoint for this chain. */
export function rpcFor(source: RpcSource | undefined, chain: string): Ask | undefined {
  const rpc = typeof source === "function" ? source(chain) : typeof source === "string" || isClient(source) ? source : source?.[chain];
  if (rpc === undefined) return undefined;
  if (typeof rpc === "string") return overHttp(rpc);
  return (method, params) => rpc.request({ method, params });
}

/** A contract at one address can have other owners on another chain, so an endpoint for the wrong chain gives wrong answers. */
export async function assertChain(ask: Ask, chain: string): Promise<void> {
  const id = parseQuantity(await ask("eth_chainId", []));
  if (id !== evmChainId(chain)) throw new Error(`the rpc given for ${chain} answers for chain ${id === null ? "unknown" : id}`);
}

/**
 * Hand a signed transaction to the network, once or again: the same bytes are the same transaction. A node that already has it
 * says so with an error, each in its own words, so after an error the question is asked plainly: do you have it?
 */
export async function sendRaw(ask: Ask, raw: string): Promise<string> {
  const hash = toHex(keccak(fromHex(raw)));
  try {
    await ask("eth_sendRawTransaction", [raw]);
  } catch (e) {
    const known = await ask("eth_getTransactionByHash", [hash]).catch(() => null);
    if (!known) throw e;
  }
  return hash;
}

/**
 * Did the node run the call and have it fail (a contract said no), as opposed to not answering? Clients wrap errors in
 * their own, so the chain of causes is searched.
 */
export function isRevert(e: unknown): boolean {
  type Wrapped = { code?: unknown; message?: unknown; cause?: unknown; info?: { error?: unknown } };
  for (let x = e as Wrapped | undefined, i = 0; x && typeof x === "object" && i < 6; i++) {
    const inner = x.info?.error as Wrapped | undefined; // where ethers keeps what the node said. Its own words are "missing revert data" for a rate limit too
    if (!inner) {
      if (x.code === 3) return true;
      if (typeof x.message === "string" && /revert|invalid opcode|out of gas|stack underflow/i.test(x.message)) return true;
    }
    x = inner ?? (x.cause as Wrapped | undefined);
  }
  return false;
}
