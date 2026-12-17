// The page carrier, site side: wallets that live in this browser (an extension, or the wallet app whose
// built-in browser is showing this page) announce themselves, and the site lists whoever answered.
// Zero dependencies, browser only.
//
// Such a wallet has no origin to pin. What stands in for it is that the user installed it: it is offered
// because it is already in their browser, under the name it claims. Everything it says is still parsed as
// strictly as any other wallet's.

import { ByowError, CORE_INFO, EVENT_ANNOUNCE, EVENT_DISCOVER, ICON_RE, MAX_ICON_CHARS, SUPPORTED_VERSIONS, fromWireError, highestCommonVersion, isPlainObject, newId, parseManifest, parseMessage, rpcRequest, safeText } from "../protocol.js";
import type { CallSpec, Carrier, WalletInfo } from "./wallet.js";
import { waitMs } from "../timers.js";

export interface AnnouncedWallet {
  /** Stable for this page load. */
  id: string;
  /** Claimed by the wallet. */
  name: string;
  icon?: string;
  /** Hand this to `new ByowWallet(carrier, { profiles })`. */
  carrier: Carrier;
}

export interface PageOptions {
  /** ms to wait for the user to decide on a request. Default 300000. `Infinity` is as long as a timer can wait, about 24 days. */
  requestTimeoutMs?: number;
}

/**
 * Listen for wallets announcing themselves and ask those already present to announce again. `onWallet` runs
 * once per wallet. Returns a function that stops listening. Call it at page load: discovery needs no click.
 */
export function discoverWallets(onWallet: (w: AnnouncedWallet) => void, o: PageOptions & { target?: EventTarget } = {}): () => void {
  const target = o.target ?? window;
  const seen = new Set<string>();
  const onAnnounce = (ev: Event) => {
    // Each thing is read once: these are the wallet's own objects, and one that is looked at twice can answer differently the second time.
    let d: { id: unknown; request: unknown; name: unknown; icon: unknown; versions: unknown[] };
    try {
      const { id, request, info, versions } = ((ev as CustomEvent).detail ?? {}) as Record<string, unknown>;
      const { name, icon } = (info ?? {}) as Record<string, unknown>;
      d = { id, request, name, icon, versions: Array.isArray(versions) ? versions.slice(0, 8) : [] };
    } catch {
      return; // looking at it was enough to make it throw
    }
    const { id, request, icon } = d;
    if (typeof request !== "function" || typeof id !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(id) || seen.has(id) || seen.size >= 16) return;
    const name = typeof d.name === "string" ? safeText(d.name, 64) : "";
    if (!name) return;
    seen.add(id);
    const ok = typeof icon === "string" && icon.length <= MAX_ICON_CHARS && ICON_RE.test(icon);
    onWallet({ id, name, ...(ok ? { icon } : {}), carrier: pageCarrier(request as PageRequest, d.versions.filter((v): v is string => typeof v === "string"), o) });
  };
  target.addEventListener(EVENT_ANNOUNCE, onAnnounce);
  target.dispatchEvent(new Event(EVENT_DISCOVER));
  return () => target.removeEventListener(EVENT_ANNOUNCE, onAnnounce);
}

type PageRequest = (message: unknown) => Promise<unknown>;

function pageCarrier(request: PageRequest, versions: string[], o: PageOptions): Carrier {
  const timeoutMs = waitMs(o.requestTimeoutMs, 300_000);
  let busy = false;

  /** One request, one answer, with the answer treated as hostile: wrong id, wrong shape or silence all fail. */
  const call = async (method: string, params: Record<string, unknown>, ms: number): Promise<unknown> => {
    const id = newId();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new ByowError("timeout", "The wallet did not answer in time.");
    const answer = await Promise.race([
      Promise.resolve().then(() => request(rpcRequest(id, method, params))),
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(late), ms))),
    ])
      .catch((e: unknown) => {
        // Only our own timeout is passed on. What a wallet throws is not ours to repeat, and not even safe to look at.
        throw e === late ? late : new ByowError("invalid_response", "The wallet failed instead of answering.");
      })
      .finally(() => clearTimeout(timer));
    const msg = parseMessage(answer);
    if (msg.kind !== "response" || msg.id !== id) throw new ByowError("invalid_response", "The wallet did not answer the request it was sent.");
    if (!msg.ok) throw fromWireError(msg.error);
    return msg.result;
  };

  return {
    kind: "page",
    async call(spec: CallSpec) {
      if (busy) throw new ByowError("busy", "A request is already in flight on this wallet handle.");
      busy = true;
      try {
        const v = highestCommonVersion(SUPPORTED_VERSIONS, versions);
        if (!v) throw new ByowError("unsupported_version", "No protocol version in common with this wallet.", { wallet: versions, sdk: SUPPORTED_VERSIONS });
        const manifest = parseManifest(await call(CORE_INFO, {}, 10_000));
        if (!manifest.versions.includes(v)) throw new ByowError("invalid_response", "Wallet manifest does not list the version it announced.");
        const req = spec.choose(manifest);
        const info: WalletInfo = { carrier: "page", origin: null, manifest };
        return { result: await call(req.method, req.params, timeoutMs), info };
      } finally {
        busy = false;
      }
    },
  };
}
