// A popup without a browser: the site's window, the wallet's window, and postMessage between them with the origins a
// browser would stamp. Enough to run the real window carrier against the real wallet server (or a hostile one) in-process.
// What only a browser can show (blocked popups, opener isolation, COOP) stays in test/e2e.

export const SITE = "https://site.example";
export const WALLET = "https://wallet.example";
export const WALLET_URL = `${WALLET}/`;

/** The wallet page's own window, as createWalletServer's `win` option takes it. */
export type WalletWindow = EventTarget & { opener: Window; close(): void };

export interface Popup {
  closed: boolean;
  /** What the site posted to the wallet, in order. */
  received: { data: any; target: string }[];
  close(): void;
  postMessage(data: unknown, target: string): void;
}

// A message is copied when it is posted, not when it arrives.
const event = (data: unknown, origin: string, source: unknown) => Object.assign(new Event("message"), { data: structuredClone(data), origin, source });

/**
 * Installs a fake `window` for the site. `run` runs once per opened popup, as the wallet page's script would.
 * Returns the popups opened so far, and `restore` to take the fake away.
 */
export function fakeBrowser(run: (win: WalletWindow, popup: Popup) => void, o: { walletOrigin?: string; siteOrigin?: string } = {}) {
  const walletOrigin = o.walletOrigin ?? WALLET;
  const siteOrigin = o.siteOrigin ?? SITE;
  const popups: Popup[] = [];
  const site = Object.assign(new EventTarget(), {
    open() {
      const wallet = new EventTarget() as WalletWindow;
      let page: "open" | "closing" | "gone" = "open";
      const popup: Popup = {
        closed: false,
        received: [],
        // As measured (experiments/opener/closing.mjs), in the shape that is hardest on the site: what the page says from `pagehide` still
        // arrives, from no window at all, and up to 4 ms after the site can see the window closed.
        close() {
          if (page !== "open") return;
          popup.closed = true;
          page = "closing";
          wallet.dispatchEvent(new Event("pagehide"));
          page = "gone";
        },
        postMessage(data, target) {
          popup.received.push({ data, target });
          if (target !== "*" && target !== walletOrigin) return; // the browser would drop it
          const ev = event(data, siteOrigin, opener);
          setTimeout(() => popup.closed || wallet.dispatchEvent(ev), 0);
        },
      };
      const opener = {
        postMessage(data: unknown, target: string) {
          if (page === "gone" || (target !== "*" && target !== siteOrigin)) return;
          const closing = page === "closing";
          const ev = event(data, walletOrigin, closing ? null : popup);
          setTimeout(() => site.dispatchEvent(ev), closing ? 4 : 0);
        },
      };
      Object.assign(wallet, { opener, close: popup.close });
      popups.push(popup);
      run(wallet, popup);
      return popup;
    },
  });
  const before = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: site, configurable: true, writable: true });
  return {
    popups,
    restore() {
      if (before) Object.defineProperty(globalThis, "window", before);
      else delete (globalThis as { window?: unknown }).window;
    },
  };
}
