// The site SDK's core: one wallet handle, whatever carried the conversation. A site integrates this once;
// any wallet that speaks the protocol then works, with no per-wallet code and nothing to approve or register.
//
// Everything a wallet says is untrusted input. This file's job is to make sure that is true in code: nothing
// goes out that a registered profile has not validated, and nothing comes back without being parsed by one.

import { ByowError, MAX_MESSAGE_CHARS, chainFamily, isChainId, isJsonValue, isPlainObject, type Manifest, type Methods, type Profile } from "../protocol.js";
import { windowCarrier, type Isolation, type WindowOptions } from "./window.js";

export type CarrierKind = "window" | "page" | "link";

export interface WalletInfo {
  /** How the wallet was reached. Sign-in over "link" can be relayed by a phishing page; "window" and "page" cannot. */
  carrier: CarrierKind;
  /** The origin the browser stamped on the wallet's messages: its identity. null when the carrier has none (page, link). */
  origin: string | null;
  /** What the wallet CLAIMS about itself. Render it as a claim, never above the origin. null when it could not be asked (link). */
  manifest: Manifest | null;
  /** Window carrier only: how well the wallet window is kept away from the site's own tab. */
  isolation?: Isolation;
  /** Link carrier only: the address the answer was sent to. */
  link?: string;
}

export interface RequestToSend {
  method: string;
  params: Record<string, unknown>;
}

/** `method` and `params` are what to send when the wallet cannot be asked first (a link has no handshake). */
export interface CallSpec extends RequestToSend {
  /** Every chain this request could be made for, best first. For a carrier whose wallets do not list their chains. */
  readonly chains: readonly string[];
  /**
   * What to send to a wallet that has said what it can do. A carrier that can read the manifest MUST call this first and
   * send what it returns. Throws to stop before the user is shown anything.
   */
  choose(manifest: Manifest): RequestToSend;
}

/** One way of handing a request to a wallet. `call` MUST do any window.open synchronously: it runs inside a click. */
export interface Carrier {
  readonly kind: CarrierKind;
  call(spec: CallSpec): Promise<{ result: unknown; info: WalletInfo }>;
  /** Put away whatever is still open, when nothing is being asked. */
  close?(): void;
}

export interface ByowOptions extends WindowOptions {
  /** Profiles that know how to validate a chain family's params and results. */
  profiles?: Profile[];
}

export interface ConnectOptions {
  /**
   * The chains this site can work with, best first: ["eip155:1440000", "xrpl:0", "stellar:pubnet"]. The first one the wallet
   * supports is used. A link cannot ask first, so there it is the first in the list.
   */
  chains: readonly string[];
  /** Your server's nonce, for proof of control. `newChallenge()` makes one that is valid on every chain. */
  challenge?: string;
}

/** An account on some chain. A claim until its proof is verified: hand the whole object to `verifyAccount` on your server. */
export interface Account {
  chain: string;
  address: string;
  publicKey?: string;
  /** Present when a challenge was sent. What it holds differs by chain, and nothing but the verifier needs to know. */
  proof?: unknown;
  /** Set by the checking profiles when the sign-in came by link: where its answer went. As strong as a QR login, and no stronger (SPEC 8.7). */
  link?: string;
}

const isCarrier = (x: unknown): x is Carrier => isPlainObject(x) && typeof x.call === "function" && typeof x.kind === "string";

/** A method a profile has declared takes and gives what it says. Any other takes an object and gives `unknown`. */
type ParamsOf<M> = M extends keyof Methods ? (Methods[M] extends { params: infer P } ? P : never) : Record<string, unknown>;
type ResultOf<M> = M extends keyof Methods ? (Methods[M] extends { result: infer R } ? R : never) : unknown;
/** Any name at all, written so that an editor still offers the declared ones. */
type MethodName = keyof Methods | (string & {});

interface Prepared extends RequestToSend {
  profile: Profile;
}

/**
 * The request as it travels, taken now. What comes back is checked against this copy, so it has to be what the wallet
 * was sent: not an object the page went on editing, and not one with fields set to undefined, which never travel.
 */
function ownCopy(params: Record<string, unknown>): Record<string, unknown> {
  if (!isJsonValue(params)) throw new ByowError("bad_params", "params must be plain JSON: no bigint, Date, Map, function or cycle");
  const text = JSON.stringify(params);
  if (text.length > MAX_MESSAGE_CHARS - 1024) throw new ByowError("bad_params", "params are too large: a wallet will not read a message over 256 KiB");
  return JSON.parse(text) as Record<string, unknown>;
}

/** Throws if the manifest already says this wallet will not do this. */
function checkManifest(r: Prepared, m: Manifest): void {
  if (!m.methods.includes(r.method)) throw new ByowError("unsupported_method", `This wallet does not implement ${r.method}.`, { wallet: m.methods });
  const chain = r.params.chain as string | undefined;
  if (chain && !m.chains.includes(chain)) throw new ByowError("unsupported_chain", `This wallet does not support ${chain}.`, { wallet: m.chains });
  r.profile.preflight?.(r.method, r.params, m);
}

function pick(candidates: readonly Prepared[], m: Manifest): Prepared {
  if (candidates.length === 1) {
    checkManifest(candidates[0]!, m);
    return candidates[0]!;
  }
  for (const c of candidates) {
    try {
      checkManifest(c, m);
      return c;
    } catch {
      /* the next one, then */
    }
  }
  throw new ByowError("unsupported_chain", "This wallet supports none of the chains this site works with.", { wallet: m.chains, site: candidates.map((c) => c.params.chain) });
}

export class ByowWallet {
  readonly carrier: Carrier;
  /** Info from the most recent successful call. */
  lastInfo: WalletInfo | null = null;
  private readonly profiles: Profile[];

  /**
   * `wallet` is a wallet URL (opened in a popup: the window carrier) or any other carrier.
   * Safe to construct inside the click handler.
   */
  constructor(wallet: string | URL | Carrier, options: ByowOptions = {}) {
    this.profiles = options.profiles ?? [];
    this.carrier = isCarrier(wallet) ? wallet : windowCarrier(wallet, options);
  }

  /**
   * Ask for an account on whichever of your chains this wallet supports, with proof when you send a challenge. The same
   * call for every chain you registered a profile for. Needs a user gesture on the window carrier.
   */
  connect<T extends Account = Account>(o: ConnectOptions): Promise<T> {
    let candidates: Prepared[];
    try {
      if (!Array.isArray(o.chains) || o.chains.length === 0) throw new ByowError("bad_params", "chains must list at least one chain");
      candidates = o.chains.map((chain) => {
        const profile = isChainId(chain) ? this.profiles.find((p) => p.family === chainFamily(chain) && p.connect) : undefined;
        if (!profile) throw new ByowError("bad_params", `No profile registered for ${String(chain)}`);
        return this.prepare(profile.connect!, { chain, ...(o.challenge === undefined ? {} : { challenge: o.challenge }) });
      });
    } catch (e) {
      return Promise.reject(e);
    }
    return this.send(candidates).then(({ result, sent }) => ({ ...(result as object), chain: sent.params.chain }) as T); // last: the chain is ours to say
  }

  /**
   * Send a method defined by a registered profile (e.g. xrpl_signTransaction, eth_sendTransaction).
   * Needs a user gesture on the window carrier, and does no awaiting before the window opens.
   * The result is typed by the method. For one of your own, say what it gives: `request<MyResult>("x_mine", { ... })`.
   */
  request<T = never, M extends MethodName = MethodName>(method: M, params?: ParamsOf<M>): Promise<[T] extends [never] ? ResultOf<M> : T> {
    let request: Prepared;
    try {
      request = this.prepare(method, (params ?? {}) as Record<string, unknown>);
    } catch (e) {
      return Promise.reject(e);
    }
    return this.send([request]).then(({ result }) => result as never);
  }

  /**
   * Close the wallet's window. It stays a little while after an answer, so that your next request can use it instead of opening another:
   * call this when there is none. Does nothing while a request is waiting, or where there is no window.
   */
  close(): void {
    this.carrier.close?.();
  }

  /** Validate a request before a wallet ever hears about it. */
  private prepare(method: string, params: Record<string, unknown>): Prepared {
    const profile = this.profiles.find((p) => p.methods.includes(method));
    if (!profile) throw new ByowError("unsupported_method", `No profile registered for ${method}; this SDK will not return a result it cannot validate.`);
    if (!isPlainObject(params)) throw new ByowError("bad_params", "params must be an object");
    const own = ownCopy(profile.prepareParams ? profile.prepareParams(method, params) : params);
    if (own.chain !== undefined) {
      if (!isChainId(own.chain)) throw new ByowError("bad_params", "params.chain must be a CAIP-2 chain id");
      if (chainFamily(own.chain) !== profile.family) throw new ByowError("bad_params", `${method} does not apply to ${own.chain}`);
    }
    profile.validateParams(method, own);
    return { profile, method, params: own };
  }

  /** Synchronous up to and including carrier.call: that is where a popup opens, and it has to be inside the click. */
  private async send(candidates: Prepared[]): Promise<{ result: unknown; sent: Prepared }> {
    let sent = candidates[0]!;
    // The answer is checked against `sent`, so a wallet in this page gets a copy: handed the thing itself, it could change what was asked.
    const travels = ({ method, params }: Prepared): RequestToSend => ({ method, params: structuredClone(params) });
    const { result, info } = await this.carrier.call({
      ...travels(sent),
      chains: candidates.flatMap((c) => (typeof c.params.chain === "string" ? [c.params.chain] : [])),
      choose: (manifest) => {
        sent = pick(candidates, manifest);
        return travels(sent);
      },
    });
    try {
      const parsed = await sent.profile.parseResult(sent.method, result, sent.params, info.link ? { link: info.link } : undefined);
      this.lastInfo = info;
      return { result: parsed, sent };
    } catch (e) {
      this.carrier.close?.(); // an answer that does not check out is the last thing to be asked of this window (SPEC 7.7)
      throw e;
    }
  }
}
