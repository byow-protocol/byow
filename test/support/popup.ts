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

const event = (data: unknown, origin: string, source: unknown) => Object.assign(new Event("message"), { data: structuredClone(data), origin, source });

/**
 * Installs a fake `window` for the site. `page` runs once per opened popup, as the wallet page's script would.
 * Returns the popups opened so far, and `restore` to take the fake away.
 */
export function fakeBrowser(page: (win: WalletWindow, popup: Popup) => void, o: { walletOrigin?: string; siteOrigin?: string } = {}) {
  const walletOrigin = o.walletOrigin ?? WALLET;
  const siteOrigin = o.siteOrigin ?? SITE;
  const popups: Popup[] = [];
  const site = Object.assign(new EventTarget(), {
    open() {
      const wallet = new EventTarget() as WalletWindow;
      const popup: Popup = {
        closed: false,
        received: [],
        close: () => void (popup.closed = true),
        postMessage(data, target) {
          popup.received.push({ data, target });
          if (target !== "*" && target !== walletOrigin) return; // the browser would drop it
          setTimeout(() => popup.closed || wallet.dispatchEvent(event(data, siteOrigin, opener)), 0);
        },
      };
      const opener = {
        postMessage(data: unknown, target: string) {
          if (target !== "*" && target !== siteOrigin) return;
          setTimeout(() => popup.closed || site.dispatchEvent(event(data, walletOrigin, popup)), 0);
        },
      };
      Object.assign(wallet, { opener, close: popup.close });
      popups.push(popup);
      page(wallet, popup);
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
