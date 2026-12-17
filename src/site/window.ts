// The window carrier, site side: the wallet is a web page, opened in a popup, spoken to over postMessage.
// Zero dependencies, browser only.
//
// A wallet URL is arbitrary, so this file assumes the page behind it is hostile: the popup is opened so it
// cannot steer the site's own tab, its origin is pinned from its first message, and nothing it sends is used
// before it has been parsed strictly.

import {
  ByowError,
  CORE_INFO,
  SUPPORTED_VERSIONS,
  fromWireError,
  highestCommonVersion,
  newId,
  parseManifest,
  parseMessage,
  rpcRequest,
} from "../protocol.js";
import { waitMs } from "../timers.js";
import { FRONT_DOOR_PATH, resolveWallet } from "./discovery.js";
import type { CallSpec, Carrier, WalletInfo } from "./wallet.js";

/**
 * How well the wallet window is kept away from the site's own tab.
 * contained     the popup's opener is a same-origin iframe and this engine stops a popup from
 *               navigating opener.top. Measured on Chromium 151 and WebKit 26.5 (experiments/opener). For other
 *               versions and for derivatives (WebViews, Electron) this is ASSUMED from the engine family via the
 *               user agent, not tested at runtime: a cross-origin probe page would be needed and there is none.
 * top-reachable the opener is the iframe, but this engine still lets the popup navigate the site's
 *               top-level tab via opener.top (measured: Firefox). A hostile wallet URL can redirect the site tab.
 * none          the popup was opened directly; opener is the site's own window. Fully navigable.
 */
export type Isolation = "contained" | "top-reachable" | "none";

export interface WindowOptions {
  /** Open the wallet from a same-origin iframe so popup.opener is not the site's window. Default true. */
  isolateOpener?: boolean;
  /** Refuse to talk to a wallet unless isolation is "contained". Default false. */
  requireContainedIsolation?: boolean;
  /** Accept a wallet whose final origin differs from the URL the user gave (it redirected). Default false. */
  allowCrossOriginRedirect?: boolean;
  /** Site policy hook: return false to refuse a wallet origin. Default: allow every wallet. */
  allowOrigin?: (origin: string) => boolean;
  /** Allow http://localhost wallets (development). Default true. */
  allowInsecureLocalhost?: boolean;
  /** window.open features. */
  windowFeatures?: string;
  /** ms from opening the popup to the wallet saying ready. Default 20000. */
  handshakeTimeoutMs?: number;
  /** ms to wait for the user to decide on a request. Default 300000. `Infinity` is as long as a timer can wait, about 24 days. */
  requestTimeoutMs?: number;
}

// One hidden about:blank iframe per page, same origin as the site and with no script of its own. Wallet
// popups are opened FROM it, so popup.opener is this frame and not the site's own window.
let sharedFrame: HTMLIFrameElement | null = null;

/** Call at page load. Idempotent. A precaution: see windowCarrier. */
export function prepareByow(): void {
  if (typeof document === "undefined") return;
  const mount = () => {
    if (sharedFrame?.isConnected || !document.body) return;
    const f = document.createElement("iframe");
    f.setAttribute("aria-hidden", "true");
    f.tabIndex = -1;
    f.style.cssText = "display:none;width:0;height:0;border:0";
    document.body.appendChild(f);
    sharedFrame = f;
  };
  if (document.body) mount();
  else document.addEventListener("DOMContentLoaded", mount, { once: true });
}

const CONTAINED_ENGINE = typeof navigator !== "undefined" && /AppleWebKit\//.test(navigator.userAgent);

const neverReady = (url: URL): ByowError =>
  new ByowError(
    "timeout",
    `The wallet at ${url.href.slice(0, 200)} never said ready. Usual causes: ` +
      (url.pathname === FRONT_DOOR_PATH ? `nothing answers at ${FRONT_DOOR_PATH}, which is where a wallet named by its domain is looked for; ` : "the URL is not a BYOW wallet; ") +
      "this site sends Cross-Origin-Opener-Policy: same-origin (use same-origin-allow-popups); or the window was closed.",
  );

/** How long a window that is gone is still listened to: what it said while closing can arrive a few ms after we see it closed (measured). */
const LAST_WORD_MS = 300;

const shut = (win: Window): void => {
  try {
    win.close();
  } catch {
    /* already gone */
  }
};

// The site has stopped listening, so the wallet window must not keep a live approve button: a user who approves
// after this would sign something the site already reported as failed.
const GIVE_UP = ["timeout", "invalid_response", "origin_mismatch", "wallet_not_allowed", "unsupported_version", "unsupported_method", "unsupported_chain", "unsupported_tx"];

/**
 * A wallet at a URL, or at a bare domain (its front door, /.well-known/byow). Safe to create inside the click
 * handler. Calling prepareByow() at page load is still advised: Chromium, WebKit and Firefox all let a popup
 * open from an iframe created inside the click (experiments/opener, variant C), but creating it early costs
 * nothing and covers engines we did not measure.
 */
export function windowCarrier(walletUrl: string | URL, options: WindowOptions = {}): Carrier {
  const url = resolveWallet(String(walletUrl), { allowInsecureLocalhost: options.allowInsecureLocalhost ?? true });
  const opts = {
    isolateOpener: options.isolateOpener ?? true,
    requireContainedIsolation: options.requireContainedIsolation ?? false,
    allowCrossOriginRedirect: options.allowCrossOriginRedirect ?? false,
    windowFeatures: options.windowFeatures ?? "popup=yes,width=440,height=760",
    handshakeTimeoutMs: waitMs(options.handshakeTimeoutMs, 20_000),
    requestTimeoutMs: waitMs(options.requestTimeoutMs, 300_000),
    allowOrigin: options.allowOrigin,
  };
  const windowName = "byow-" + newId().slice(0, 12);
  let busy = false;
  let lastWindow: Window | null = null;
  if (opts.isolateOpener) prepareByow();

  /** Must run synchronously inside the user's click: any await before window.open and browsers block it. */
  const openPopup = (): { win: Window; host: Window; isolation: Isolation } => {
    if (opts.isolateOpener) prepareByow(); // again: the page may have replaced everything in it since
    // Opening the same address in the same window, with a fragment, only moves the fragment: the wallet would not load, and never speak.
    const name = url.hash ? "byow-" + newId().slice(0, 12) : windowName;
    const via = opts.isolateOpener ? sharedFrame?.contentWindow : null;
    if (via) {
      const win = via.open(url.href, name, opts.windowFeatures);
      if (win) return { win, host: via, isolation: CONTAINED_ENGINE ? "contained" : "top-reachable" };
    }
    const win = window.open(url.href, name, opts.windowFeatures);
    if (!win) throw new ByowError("popup_blocked", "The browser blocked the wallet window. Open it from a click.");
    return { win, host: window, isolation: "none" };
  };

  return {
    kind: "window",
    close() {
      if (!busy) lastWindow?.close();
    },
    call(spec: CallSpec) {
      if (busy) return Promise.reject(new ByowError("busy", "A request is already in flight on this wallet handle."));
      // Everything up to and including openPopup is synchronous on purpose.
      let opened: ReturnType<typeof openPopup>;
      try {
        opened = openPopup();
      } catch (e) {
        return Promise.reject(e);
      }
      busy = true;
      const { win, host, isolation } = opened;
      lastWindow = win;
      const chan = new Channel(host, win, url, opts);
      return (async () => {
        try {
          if (opts.requireContainedIsolation && isolation !== "contained") {
            throw new ByowError("wallet_not_allowed", `Wallet isolation is "${isolation}"; this site requires "contained".`);
          }
          const wallet = await chan.ready(opts.handshakeTimeoutMs);
          const v = highestCommonVersion(SUPPORTED_VERSIONS, wallet.versions);
          if (!v) throw new ByowError("unsupported_version", "No protocol version in common with this wallet.", { wallet: wallet.versions, sdk: SUPPORTED_VERSIONS });

          const manifest = parseManifest(await chan.call(CORE_INFO, {}, 10_000));
          if (!manifest.versions.includes(v)) throw new ByowError("invalid_response", "Wallet manifest does not list the version it announced.");
          const request = spec.choose(manifest); // refuses here, before the user is shown anything
          const info: WalletInfo = { carrier: "window", origin: wallet.origin, manifest, isolation };

          const result = await chan.call(request.method, request.params, opts.requestTimeoutMs, true);
          return { result, info };
        } catch (e) {
          if (e instanceof ByowError && GIVE_UP.includes(e.code)) shut(win);
          throw e;
        } finally {
          chan.dispose();
          busy = false;
        }
      })();
    },
  };
}

/** One popup document's conversation. Pins the wallet origin on byow_ready; ignores everything else. */
class Channel {
  private pinned: string | null = null;
  private onReady: ((w: { origin: string; versions: string[] }) => void) | null = null;
  private onFatal: ((e: ByowError) => void) | null = null;
  private pending = new Map<string, (r: { ok: true; result: unknown } | { ok: false; error: ByowError }) => void>();

  constructor(
    private readonly host: Window,
    private readonly win: Window,
    private readonly url: URL,
    private readonly opts: { allowCrossOriginRedirect: boolean; allowOrigin?: (o: string) => boolean },
  ) {
    // Replies may come to the opener (the isolating iframe) or, from wallets that answer `event.source`,
    // to the top window that sent the request. Listen on both; the source and origin gates are identical.
    host.addEventListener("message", this.onMessage);
    if (host !== window) window.addEventListener("message", this.onMessage);
  }

  dispose(): void {
    this.host.removeEventListener("message", this.onMessage);
    window.removeEventListener("message", this.onMessage);
  }

  ready(timeoutMs: number): Promise<{ origin: string; versions: string[] }> {
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(t);
        clearInterval(gone);
      };
      const t = setTimeout(() => this.onFatal?.(neverReady(this.url)), timeoutMs);
      // A window that stays closed will never speak: the user shut it, or a COOP header cut it off (which looks the same from
      // here). Either way there is nothing to wait for. Three looks in a row, so that a window still opening is not mistaken.
      let looks = 0;
      const gone = setInterval(() => {
        looks = this.win.closed ? looks + 1 : 0;
        if (looks >= 3) this.onFatal?.(neverReady(this.url));
      }, 300);
      this.onReady = (w) => {
        done();
        resolve(w);
      };
      this.onFatal = (e) => {
        done();
        reject(e);
      };
    });
  }

  call(method: string, params: Record<string, unknown>, timeoutMs: number, interactive = false): Promise<unknown> {
    const origin = this.pinned;
    if (!origin) return Promise.reject(new ByowError("internal", "call before ready"));
    const id = newId();
    return new Promise((resolve, reject) => {
      // The window is gone, or is told to go. A wallet that has signed something says so on its way out, and that is the answer: without it
      // the site would report a payment that is being made as one that is not (SPEC 7.7).
      let ending: ReturnType<typeof setTimeout> | undefined;
      const end = (why: ByowError) => void (ending ??= setTimeout(() => this.pending.get(id)?.({ ok: false, error: why }), LAST_WORD_MS));
      const late = setTimeout(() => {
        shut(this.win); // nobody is waiting any more, so nobody may go on to approve
        end(new ByowError("timeout", "The wallet did not answer in time."));
      }, timeoutMs);
      // A user who closes the window has said no. Anything else (timeout, blocked) is not a "no".
      const gone = interactive ? setInterval(() => this.win.closed && end(new ByowError("user_rejected", "The wallet window was closed.")), 300) : undefined;
      this.pending.set(id, (r) => {
        this.pending.delete(id);
        clearTimeout(late);
        clearTimeout(ending);
        clearInterval(gone);
        if (r.ok) resolve(r.result);
        else reject(r.error);
      });
      this.win.postMessage(rpcRequest(id, method, params), origin);
    });
  }

  private onMessage = (ev: MessageEvent): void => {
    // In WebKit and Firefox what a window says while it closes comes from no window (measured). It counts as an answer, below, and nothing
    // else: the request's id is a secret between this page and the wallet.
    if (ev.source !== this.win && ev.source !== null) return; // some other window, or a stale popup
    if (ev.origin === "null") return; // opaque origins have no identity to pin
    if (this.pinned && ev.origin !== this.pinned) return; // the popup navigated: not the wallet we pinned

    const msg = parseMessage(ev.data);
    if (msg.kind === "ready") {
      if (this.pinned || ev.source === null) return;
      if (!this.opts.allowCrossOriginRedirect && ev.origin !== this.url.origin) {
        this.onFatal?.(new ByowError("origin_mismatch", `The wallet redirected away from ${this.url.origin} to ${ev.origin}.`, { expected: this.url.origin, actual: ev.origin }));
        return;
      }
      if (this.opts.allowOrigin && !this.opts.allowOrigin(ev.origin)) {
        this.onFatal?.(new ByowError("wallet_not_allowed", `This site does not accept the wallet at ${ev.origin}.`, { origin: ev.origin }));
        return;
      }
      this.pinned = ev.origin;
      this.onReady?.({ origin: ev.origin, versions: msg.versions });
      return;
    }
    if (!this.pinned || (msg.kind !== "response" && msg.kind !== "malformed") || msg.id === undefined) return;
    const done = this.pending.get(msg.id);
    if (!done) return;
    // An answer that is too large or not JSON is still the answer. Waiting out the timeout would only hide why.
    if (msg.kind === "malformed") done({ ok: false, error: new ByowError("invalid_response", `The wallet's answer is not a valid message: ${msg.why}.`) });
    else if (msg.ok) done({ ok: true, result: msg.result });
    else done({ ok: false, error: fromWireError(msg.error) });
  };
}
