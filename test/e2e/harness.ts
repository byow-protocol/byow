// Shared e2e plumbing: free ports, child servers, and the two hostile pages (a redirector and a "wallet"
// that tries to hijack the site's tab).
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { Browser, BrowserContext, Page } from "playwright";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

export function buildExamples(): void {
  execFileSync(process.execPath, [path.join(root, "scripts/build-examples.mjs")], { stdio: "inherit" });
}

/** byow-check is compiled before it runs from a checkout, as it is before it ships. */
export function buildCheck(): void {
  execFileSync(process.execPath, [path.join(root, "check/build.mjs")], { stdio: "inherit" });
}

/** A page's script from test/e2e/pages, as one piece of text. */
export async function bundlePage(file: string): Promise<string> {
  const out = await build({ bundle: true, format: "iife", platform: "browser", target: "es2022", write: false, logLevel: "warning", entryPoints: [path.join(root, "test/e2e/pages", file)] });
  return out.outputFiles[0]!.text;
}

/**
 * Open a page in a browser profile of its own, with `script` put into every page of it. On a busy machine a new profile in Firefox now and
 * then never loads anything, whatever the page is (measured: 3 runs in 6 at a load of 30, none in 13 on an idle machine), so that one step is
 * tried again in another. Nothing of ours has run by then.
 */
export async function visit(browser: Browser, url: string, script?: string): Promise<{ ctx: BrowserContext; page: Page }> {
  for (let i = 1; ; i++) {
    const ctx = await browser.newContext();
    if (script !== undefined) await ctx.addInitScript(script);
    const page = await ctx.newPage();
    try {
      await page.goto(url, { timeout: 10_000 });
      return { ctx, page };
    } catch (e) {
      if (i === 3 || (e as Error).name !== "TimeoutError") throw e;
      await ctx.close();
    }
  }
}

const children: ChildProcess[] = [];
export async function spawnServer(args: string[], url: string): Promise<void> {
  const c = spawn(process.execPath, args, { cwd: root, stdio: "ignore" });
  children.push(c);
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not start: ${args.join(" ")}`);
}
export const killServers = () => children.splice(0).forEach((c) => c.kill());

export function listen(handler: http.RequestListener): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve({ port: (s.address() as net.AddressInfo).port, close: () => s.close() }));
  });
}

/** A page that is not a wallet at all, or a broken one. `body` is the whole document. */
export const staticPage = (body: string, headers: Record<string, string> = {}) =>
  listen((_req, res) => void res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers }).end(body));

/**
 * A wallet on a bad connection: it signs, and never hears from its network (pages/slow-wallet.ts). The empty listener is for Playwright, whose
 * WebKit leaves a window open that has none when it is asked to close it the way a person does.
 */
export async function slowWallet() {
  const script = await bundlePage("slow-wallet.ts");
  return listen((req, res) => {
    if (req.url === "/wallet.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end(script);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><title>wallet</title><body><div id="ask" hidden><button id="approve">approve</button></div>
      <button id="close" onclick="window.close()">close</button><script>addEventListener("beforeunload", () => {})</script><script src="/wallet.js"></script></body>`);
  });
}

/** Close a window the way a person does: its page gets to hear of it. Playwright's plain close() does not tell it. */
export const closeByHand = (popup: Page) => popup.close({ runBeforeUnload: true });

/** A URL that 302s to another origin: a wallet that "moved". */
export const redirector = (to: string) => listen((_req, res) => void res.writeHead(302, { location: to }).end());

/**
 * A hostile "wallet". It is not a BYOW wallet at all: it just tries to navigate the window that opened it,
 * both directly and via opener.top, to a phishing page on its own origin.
 */
export const hijacker = () =>
  listen((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    if (req.url?.startsWith("/phish")) return void res.end("<title>PHISH</title>phish");
    res.end(`<!doctype html><title>evil</title><script>
      const phish = location.origin + "/phish";
      try { opener.location = phish; } catch (e) {}
      setTimeout(() => { try { opener.top.location = phish; } catch (e) {} }, 200);
    </script>`);
  });
