// One browser, one raw-protocol harness page, and the few things a check does with them. The harness does
// not use this repo's site SDK: it tests a wallet against the spec, not against our own client.
import http from "node:http";
import net from "node:net";
import type { BrowserContext, Page } from "playwright-core";
import type { Engine } from "./args.js";
import { launch } from "./browser.js";
import harnessHtml from "./harness.html";
import relayHtml from "./relay.html";
import { request } from "./wire.js";

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
const serve = (html: string) => (_req: http.IncomingMessage, res: http.ServerResponse) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(html);
};
const listen = (port: number, h: http.RequestListener) =>
  new Promise<http.Server>((resolve) => {
    const s = http.createServer(h);
    s.listen(port, "127.0.0.1", () => resolve(s));
  });

export interface Reply {
  origin: string;
  data: any;
}

export class Session {
  /** The harness's origin: what a wallet must write into a sign-in proof. */
  readonly topOrigin: string;
  /** A second origin on loopback, for the origin-lock check. */
  readonly relayBase: string;
  readonly browserName: string;
  private markFrom = 0;
  private readonly popups: Page[] = [];

  private constructor(
    readonly walletUrl: URL,
    private readonly page: Page,
    private readonly ctx: BrowserContext,
    private readonly close_: () => Promise<void>,
    topOrigin: string,
    relayBase: string,
    browserName: string,
  ) {
    this.topOrigin = topOrigin;
    this.relayBase = relayBase;
    this.browserName = browserName;
    ctx.on("page", (p) => this.popups.push(p));
  }

  static async start(engine: Engine, walletUrl: URL, o: { headed: boolean; manual?: boolean }): Promise<Session> {
    const [pa, pb] = [await freePort(), await freePort()];
    // Two different origins on loopback: 127.0.0.1 hosts the harness, localhost hosts the second-origin relay.
    const servers = [await listen(pa, serve(harnessHtml)), await listen(pb, serve(relayHtml))];
    let browser;
    try {
      const launched = await launch(engine, o);
      browser = launched.browser;
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const s = new Session(
        walletUrl,
        page,
        ctx,
        async () => {
          await browser!.close().catch(() => {});
          servers.forEach((x) => x.close());
        },
        `http://127.0.0.1:${pa}`,
        `http://localhost:${pb}/`,
        launched.name,
      );
      await page.goto(s.topOrigin + "/");
      return s;
    } catch (e) {
      await browser?.close().catch(() => {});
      servers.forEach((x) => x.close());
      throw e;
    }
  }

  close(): Promise<void> {
    return this.close_();
  }

  /** Open the wallet from the harness's isolating iframe, as a site does, and wait for byow_ready. */
  async open(ms = 15000): Promise<boolean> {
    await this.page.evaluate(() => (window as any).H.fresh());
    await this.page.evaluate((u) => void ((window as any).__want = u), this.walletUrl.href);
    const from = await this.page.evaluate(() => (window as any).H.mark());
    await this.page.click("#open");
    const ready = await this.page.evaluate(([f, t]) => (window as any).H.waitFor({ ready: true }, t, f), [from, ms] as const);
    this.markFrom = from;
    return !!ready;
  }

  send(msg: unknown): Promise<unknown> {
    return this.page.evaluate((m) => (window as any).H.send(m), msg as object);
  }

  wait(spec: object, ms: number): Promise<Reply | null> {
    return this.page.evaluate(([s, t, f]) => (window as any).H.waitFor(s, t, f), [spec, ms, this.markFrom] as const);
  }

  /** How many responses have arrived since the wallet opened. */
  strays(): Promise<number> {
    return this.page.evaluate((f) => (window as any).H.responses(f) as number, this.markFrom);
  }

  /** A fresh wallet document, then one request, then its response (or null). */
  async ask(id: string, method: string, params?: unknown, ms = 2500): Promise<{ ready: boolean; res: any }> {
    if (!(await this.open())) return { ready: false, res: null };
    await this.send(request(id, method, params));
    return { ready: true, res: (await this.wait({ id }, ms))?.data ?? null };
  }

  /** Press the first visible match for `selector` in a wallet window, if there is one. */
  private async press(selector: string, timeout?: number): Promise<boolean> {
    for (const p of this.popups) {
      let pressing = false;
      try {
        const button = p.locator(selector).filter({ visible: true }).first();
        if (new URL(p.url()).origin !== this.walletUrl.origin || !(await button.isVisible())) continue;
        pressing = true;
        await button.click(timeout === undefined ? {} : { timeout });
        return true;
      } catch {
        // A wallet may close its window the moment it is pressed, and in Firefox Playwright then throws. The press did land.
        if (pressing && p.isClosed()) return true;
        /* otherwise the page is navigating */
      }
    }
    return false;
  }

  /** Press the first visible match for `selector` in a wallet window, as soon as there is one. */
  async clickInWallet(selector: string): Promise<boolean> {
    for (let i = 0; i < 60; i++) {
      if (await this.press(selector)) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  /**
   * Wait for the answer to something that has been approved. Some wallets take more than one press (unlock, then share): while there is no
   * answer, whatever matches is pressed again, no more often than a person would.
   */
  async waitApproving(selector: string, spec: object, ms: number): Promise<Reply | null> {
    const until = Date.now() + ms;
    for (;;) {
      const reply = await this.wait(spec, Math.max(0, Math.min(1000, until - Date.now())));
      if (reply || Date.now() >= until) return reply;
      await this.press(selector, 1000);
    }
  }

  /** Run the origin-lock probe: load a second origin into the very iframe that opened the wallet and see what it hears back. */
  async probeSecondOrigin(messages: object[]): Promise<Reply[]> {
    const winName = await this.page.evaluate(() => (window as any).H.winName);
    const walletOrigin = await this.page.evaluate(() => (window as any).H.walletOrigin);
    await this.page.evaluate(() => void ((window as any).H.relayResult = null));
    await this.page.evaluate(([u]) => (window as any).H.navigateOpener(u), [`${this.relayBase}?name=${winName}&target=${encodeURIComponent(walletOrigin)}&top=${encodeURIComponent(this.topOrigin)}&send=${encodeURIComponent(JSON.stringify(messages))}`]);
    await this.page.waitForFunction(() => (window as any).H.relayResult, undefined, { timeout: 8000 });
    return (await this.page.evaluate(() => (window as any).H.relayResult)).got as Reply[];
  }
}
