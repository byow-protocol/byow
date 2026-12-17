// The EVM side of BYOW in real browsers: apps written for viem and for ethers, driving a wallet in a popup through the
// EIP-1193 provider, and an extension of the kind people already have, signing in to a site that only speaks BYOW.
//
// Popup blockers are on here, because these libraries await things of their own between the click and the request. Chromium's
// needs the full browser (its headless shell has none), and Playwright's WebKit cannot turn one on.
import { chromium, firefox, webkit, type Browser, type BrowserContext, type Page } from "playwright";
import { parseTransaction, recoverTransactionAddress, keccak256, type Hex } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildExamples, bundlePage, closeByHand, freePort, killServers, listen, slowWallet, spawnServer, visit } from "./harness.js";

const all = [
  ["chromium", () => chromium.launch({ channel: "chromium", ignoreDefaultArgs: ["--disable-popup-blocking"] })],
  ["webkit", () => webkit.launch()],
  ["firefox", () => firefox.launch({ firefoxUserPrefs: { "dom.disable_open_during_load": true } })],
] as const;
const only = process.env.E2E_ENGINES?.split(",");
const engines = only ? all.filter(([n]) => only.includes(n)) : all;

let siteUrl = "";
let walletUrl = "";
let app = { port: 0, close: () => {} };
let slow = { port: 0, close: () => {} };
let extension = "";
const sent = new Map<string, Hex>();

/** A chain that takes what it is given and can show it again. */
async function node(method: string, params: any[]): Promise<unknown> {
  switch (method) {
    case "eth_chainId":
      return "0x161c28";
    case "eth_blockNumber":
      return "0x10";
    case "eth_estimateGas":
      return "0x5208";
    case "eth_sendRawTransaction": {
      const hash = keccak256(params[0]);
      sent.set(hash, params[0]);
      return hash;
    }
    case "eth_getTransactionByHash": {
      const raw = sent.get(params[0]);
      if (!raw) return null;
      const t = parseTransaction(raw) as any;
      const hex = (v: bigint | number | undefined) => "0x" + BigInt(v ?? 0).toString(16);
      return { hash: params[0], type: "0x2", from: await recoverTransactionAddress({ serializedTransaction: raw as never }), to: t.to, nonce: hex(t.nonce), gas: hex(t.gas), value: hex(t.value), input: t.data ?? "0x", chainId: hex(t.chainId), maxFeePerGas: hex(t.maxFeePerGas), maxPriorityFeePerGas: hex(t.maxPriorityFeePerGas), gasPrice: hex(t.maxFeePerGas), accessList: [], r: t.r, s: t.s, yParity: hex(t.yParity), v: hex(t.yParity), blockNumber: null, blockHash: null, transactionIndex: null };
    }
    default:
      throw new Error(`no ${method} here`);
  }
}

beforeAll(async () => {
  buildExamples();
  const [page, injected] = [await bundlePage("evm-app.ts"), await bundlePage("injected.ts")];
  extension = injected;
  app = await listen((req, res) => {
    if (req.url === "/app.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end(page);
    if (req.url !== "/rpc") return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cross-origin-opener-policy": "same-origin-allow-popups" }).end(`<!doctype html><title>EVM app</title><body><pre id="out"></pre><script src="/app.js"></script></body>`);
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      const one = async (r: any) => node(r.method, r.params ?? []).then((result) => ({ jsonrpc: "2.0", id: r.id, result }), (e: Error) => ({ jsonrpc: "2.0", id: r.id, error: { code: -32601, message: e.message } }));
      const asked = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(asked) ? await Promise.all(asked.map(one)) : await one(asked)));
    });
  });
  slow = await slowWallet();
  const [sitePort, walletPort] = [await freePort(), await freePort()];
  siteUrl = `http://localhost:${sitePort}`;
  walletUrl = `http://localhost:${walletPort}`;
  await spawnServer(["examples/demo-dapp/dist/server.mjs", String(sitePort)], siteUrl + "/");
  await spawnServer(["examples/static-server.mjs", "examples/toy-wallet", String(walletPort)], walletUrl + "/");
});
afterAll(() => {
  killServers();
  app.close();
  slow.close();
});

describe.each(engines)("%s", (name, launch) => {
  let browser: Browser;
  let ctx: BrowserContext;
  let page: Page;
  beforeAll(async () => void (browser = await launch()));
  afterAll(async () => void (await browser.close()));

  const open = async (wallet = `${walletUrl}/?mock=1`) => {
    await ctx?.close();
    ({ ctx, page } = await visit(browser, `http://localhost:${app.port}/?wallet=${encodeURIComponent(wallet)}`));
  };
  const result = async () => {
    await page.waitForFunction(() => document.getElementById("out")!.textContent !== "");
    return JSON.parse((await page.textContent("#out"))!);
  };
  let popup: Page | undefined;
  /** Click something in the app, approve it in the wallet, and give back what the app printed and the wallet showed. */
  const approve = async (button: string) => {
    if (!popup || popup.isClosed()) [popup] = await Promise.all([ctx.waitForEvent("page"), page.click(`#${button}`)]);
    else await page.click(`#${button}`);
    await popup.waitForSelector("#ask:not([hidden])");
    const rows = (await popup.textContent("#rows"))!;
    await popup.click("#approve");
    return { rows, result: await result() };
  };

  if (name !== "webkit") {
    it("control: the popup blocker is on, and blocks a window 7 seconds after a click", async () => {
      await open();
      await page.click("#blocker");
      expect(await result()).toEqual({ blocked: true });
    });
  }

  for (const lib of ["viem", "ethers"]) {
    it(`an app written for ${lib} connects, signs and pays through a wallet in a popup`, async () => {
      popup = undefined;
      await open();
      const [address] = (await approve(`${lib}-connect`)).result as string[];
      expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/);

      const sign = await approve(`${lib}-sign`);
      expect(sign.rows).toContain("gm 😀");
      expect(sign.result).toEqual({ valid: true });

      if (lib === "viem") {
        const typed = await approve("viem-typed");
        expect(typed.rows).toContain("tea");
        expect(typed.result).toEqual({ valid: true });
      }

      const send = await approve(`${lib}-send`);
      expect(send.rows).toContain("0.5 XRP");
      // The wallet had no network and gave the signed transaction back. The provider submitted it, and it is the one that was shown.
      const raw = sent.get(send.result.hash)!;
      expect(parseTransaction(raw)).toMatchObject({ to: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed".toLowerCase(), value: 500_000_000_000_000_000n, chainId: 1449000 });
      expect(await recoverTransactionAddress({ serializedTransaction: raw as never })).toBe(address);
    });
  }

  it("a rejection reaches the app as the 4001 its library looks for", async () => {
    popup = undefined;
    await open();
    const [p] = await Promise.all([ctx.waitForEvent("page"), page.click("#viem-connect")]);
    await p.waitForSelector("#ask:not([hidden])");
    await p.click("#reject");
    expect(await result()).toMatchObject({ code: 4001 });
  });

  it("a wallet closed while it sends a payment is not a rejection: viem gets its transaction, and the app's own node gets to send it", async () => {
    await open(`http://localhost:${slow.port}/`);
    const [p] = await Promise.all([ctx.waitForEvent("page"), page.click("#viem-connect")]);
    await p.click("#approve");
    const [address] = (await result()) as string[];
    await page.click("#viem-send");
    await p.waitForSelector("#ask:not([hidden])");
    await p.click("#approve");
    await p.waitForFunction(() => document.title === "sending");
    await closeByHand(p);
    const { hash } = await result();
    expect(await recoverTransactionAddress({ serializedTransaction: sent.get(hash)! as never })).toBe(address);
  });

  it("an extension people already have signs in to a site that speaks BYOW, and is moved to the XRPL EVM first", async () => {
    await ctx?.close();
    ({ ctx, page } = await visit(browser, `${siteUrl}/`, extension));
    await page.waitForSelector("#connect:not([disabled])");
    await page.click("#here button:has-text('Some Extension')");
    await page.waitForSelector('#status[data-state="connected"]', { state: "attached" });
    // The site lists the XRP Ledger first. This wallet has no such chain, and got the first one that it can have.
    expect(await page.locator("#status").getAttribute("data-chain")).toBe("eip155:1449000");
    expect(await page.locator("#status").getAttribute("data-carrier")).toBe("page");
    expect(await page.textContent("#me")).toBe("0x2c7536E3605D9C16a7a3D7b1898e529396a65c23");
    expect(await page.evaluate(() => (window as any).added)).toMatchObject({ chainId: "0x161c28", nativeCurrency: { symbol: "XRP", decimals: 18 } });
    expect(await page.textContent("#origin-label")).toBe("Wallet in this browser");
  });
});
