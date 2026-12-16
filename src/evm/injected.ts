// The EVM extensions people already have, as BYOW wallets. Every current one announces itself with EIP-6963, so this needs no
// list and names nobody: a site that integrates BYOW keeps each of them, through the same handle, the same requests and
// the same checks as any other wallet. Browser only.
//
// What such a wallet cannot give is the signed transaction: it answers a payment with a hash alone, so `verified` is
// false and the chain has to show it. A sign-in and a signature are checked like everybody else's.

import { ByowError, ICON_RE, MAX_ICON_CHARS, SUPPORTED_VERSIONS, isPlainObject, safeText, type ErrorCode } from "../protocol.js";
import { signInText } from "../signin.js";
import type { AnnouncedWallet } from "../site/page.js";
import type { Carrier, RequestToSend } from "../site/wallet.js";
import { checksumAddress, isAddress, isHex, looseInteger, sameAddress, toHex, toQuantity, utf8 } from "./encoding.js";
import { EVM_ACCOUNT_NAME, EVM_CHAINS, EVM_CONNECT, EVM_FAMILY, EVM_SEND, EVM_SIGN_MESSAGE, EVM_SIGN_TYPED_DATA, evm, evmChainId, parseTypedData, type EvmChain } from "./profile.js";
import type { Eip1193Provider } from "./provider.js";

type Request = Pick<Eip1193Provider, "request">;

export interface InjectedOptions {
  /** Details for a chain the user's wallet may not know, so that it can offer to add it. EVM_CHAINS covers the XRPL EVM and Flare. */
  chains?: Readonly<Record<string, EvmChain>>;
  /** Default: window. */
  target?: EventTarget;
  /** The page's origin, for the sign-in text. Default: location.origin. */
  origin?: () => string;
}

/** What the number a wallet failed with means here. Unknown numbers stay generic: the text is the wallet's, not ours to pass on. */
const MEANING: Record<number, [ErrorCode, string]> = {
  4001: ["user_rejected", "The user declined."],
  4100: ["site_not_allowed", "The wallet does not allow this site to do that."],
  4200: ["unsupported_method", "The wallet does not support that."],
  4900: ["internal", "The wallet is not connected to any chain."],
  4901: ["unsupported_chain", "The wallet is not on that chain."],
  4902: ["unsupported_chain", "The wallet does not know that chain."],
  [-32002]: ["busy", "The wallet is already showing a request."],
  [-32601]: ["unsupported_method", "The wallet does not support that."],
  [-32602]: ["bad_params", "The wallet refused the request's parameters."],
};
/** Some wallets wrap the error that says what happened in a general one. */
const codeOf = (e: unknown): number | undefined => {
  const { code, data } = (typeof e === "object" && e !== null ? e : {}) as { code?: unknown; data?: { originalError?: { code?: unknown } } };
  const inner = data?.originalError?.code;
  return typeof inner === "number" ? inner : typeof code === "number" ? code : undefined;
};

function asByowError(e: unknown): ByowError {
  if (e instanceof ByowError) return e;
  const [code, message] = MEANING[codeOf(e) ?? 0] ?? ["internal", "The wallet failed to process the request."];
  return new ByowError(code, message);
}

const unusable = (what: string): never => {
  throw new ByowError("invalid_response", `The wallet answered with something that is not ${what}.`);
};

/**
 * Listen for EVM wallets in this browser. `onWallet` runs once per wallet, and what it is given goes to
 * `new ByowWallet(w.carrier, { profiles })` exactly like a wallet from `discoverWallets`. Returns a function that stops
 * listening. Call it at page load.
 */
export function discoverInjectedWallets(onWallet: (w: AnnouncedWallet) => void, o: InjectedOptions = {}): () => void {
  const target = o.target ?? window;
  const seen = new Set<string>();
  const onAnnounce = (ev: Event) => {
    const d = (ev as CustomEvent).detail as unknown;
    if (!isPlainObject(d) || !isPlainObject(d.info) || typeof (d.provider as { request?: unknown } | null | undefined)?.request !== "function") return;
    const { uuid, name: claimed, icon } = d.info;
    const name = typeof claimed === "string" ? safeText(claimed, 64) : "";
    if (typeof uuid !== "string" || uuid.length < 8 || uuid.length > 64 || !name || seen.has(uuid) || seen.size >= 32) return;
    seen.add(uuid);
    const ok = typeof icon === "string" && icon.length <= MAX_ICON_CHARS && ICON_RE.test(icon);
    onWallet({ id: uuid, name, ...(ok ? { icon } : {}), carrier: injectedCarrier(d.provider as unknown as Request, name, o) });
  };
  target.addEventListener("eip6963:announceProvider", onAnnounce);
  target.dispatchEvent(new Event("eip6963:requestProvider"));
  return () => target.removeEventListener("eip6963:announceProvider", onAnnounce);
}

/** One EIP-1193 provider as a carrier. Exported for a provider you already hold (a wallet's own SDK, say). */
export function injectedCarrier(provider: Request, name = "Browser wallet", o: InjectedOptions = {}): Carrier {
  let busy = false;
  const ask = (method: string, params: unknown[] = []): Promise<unknown> => provider.request({ method, params });

  /** These wallets have one current chain. Every BYOW request names its own, so move there first, adding it if need be. */
  const onChain = async (chain: string): Promise<void> => {
    const want = evmChainId(chain);
    const chainId = toQuantity(want);
    const there = async () => looseInteger(await ask("eth_chainId")) === want;
    /** A wallet may say that it has switched a moment before it has. */
    const soon = async () => {
      for (let i = 0; i < 20; i++) {
        if (await there()) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    };
    if (await there()) return;
    try {
      await ask("wallet_switchEthereumChain", [{ chainId }]);
    } catch (e) {
      const c = o.chains?.[chain] ?? EVM_CHAINS[chain];
      // 4902 is "unknown chain". Some wallets wrap it in a generic failure, so anything but a "no" is worth one try at adding.
      if (codeOf(e) === 4001 || !c?.rpc) throw e;
      await ask("wallet_addEthereumChain", [{ chainId, chainName: c.name, nativeCurrency: { name: c.coin, symbol: c.coin, decimals: 18 }, rpcUrls: [c.rpc], ...(c.explorer ? { blockExplorerUrls: [c.explorer] } : {}) }]);
      if (!(await there())) await ask("wallet_switchEthereumChain", [{ chainId }]);
    }
    if (!(await soon())) throw new ByowError("unsupported_chain", "The wallet stayed on another chain.");
  };

  /** Ask for access, and use the account the site named when the wallet has it. */
  const accountFor = async (asked: unknown): Promise<string> => {
    const list = await ask("eth_requestAccounts");
    const accounts = Array.isArray(list) ? list.filter(isAddress) : [];
    if (accounts.length === 0) return unusable("an account");
    if (asked === undefined) return checksumAddress(accounts[0]!);
    const match = accounts.find((a) => sameAddress(a, String(asked)));
    if (!match) throw new ByowError("wrong_account", "The wallet has not shared the account the site asked for.");
    return checksumAddress(match);
  };
  const signature = (v: unknown): string => (isHex(v) && v.length > 2 ? v : unusable("a signature"));

  const run = async ({ method, params: p }: RequestToSend): Promise<unknown> => {
    const chain = String(p.chain);
    if (method === EVM_CONNECT) {
      const address = await accountFor(undefined);
      if (p.challenge === undefined) return { address };
      await onChain(chain); // some wallets refuse a sign-in for a chain they are not on, and a smart account signs per chain
      const origin = (o.origin ?? (() => location.origin))();
      const message = signInText({ origin, blockchain: EVM_ACCOUNT_NAME, address, reference: chain.slice(EVM_FAMILY.length + 1), challenge: String(p.challenge), issuedAt: new Date().toISOString() });
      return { address, proof: { message, signature: signature(await ask("personal_sign", [toHex(utf8(message)), address])) } };
    }
    const address = await accountFor(p.account ?? (p.tx as { from?: unknown } | undefined)?.from);
    await onChain(chain);
    if (method === EVM_SIGN_MESSAGE) return { address, signature: signature(await ask("personal_sign", [p.data ?? toHex(utf8(String(p.message))), address])) };
    if (method === EVM_SIGN_TYPED_DATA) return { address, signature: signature(await ask("eth_signTypedData_v4", [address, JSON.stringify(parseTypedData(p.typedData))])) }; // with the domain's type spelled out: some wallets take a missing one for an empty one
    if (method === EVM_SEND) {
      const hash = await ask("eth_sendTransaction", [{ ...(p.tx as object), from: address }]);
      return isHex(hash) && hash.length === 66 ? { hash, submitted: true } : unusable("a transaction hash");
    }
    throw new ByowError("unsupported_method", `${method} is not something this wallet is asked for.`);
  };

  return {
    kind: "page",
    async call(spec) {
      if (busy) throw new ByowError("busy", "A request is already in flight on this wallet handle.");
      busy = true;
      try {
        // Such a wallet does not list its chains: it is asked to move to the one that is wanted, and refuses for itself. So it
        // is taken to have whichever of the site's chains are EVM chains.
        const manifest = { name, versions: [...SUPPORTED_VERSIONS], chains: spec.chains.filter((c) => c.startsWith(EVM_FAMILY + ":")), methods: ["byow_info", ...evm.methods] };
        const result = await run(spec.choose(manifest));
        return { result, info: { carrier: "page" as const, origin: null, manifest } };
      } catch (e) {
        throw asByowError(e);
      } finally {
        busy = false;
      }
    },
  };
}
