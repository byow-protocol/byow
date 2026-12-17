// A wallet's window that is closed while a payment is on its way, in real browsers. What a closing page can still say, and what the page
// that opened it still hears, is each browser's own business (experiments/opener/closing.mjs), so this cannot be shown in-process.
import { chromium, firefox, webkit, type Browser, type BrowserContext, type BrowserType, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildExamples, closeByHand, freePort, killServers, slowWallet, spawnServer, visit } from "./harness.js";

const all: [string, BrowserType][] = [["chromium", chromium], ["webkit", webkit], ["firefox", firefox]];
const only = process.env.E2E_ENGINES?.split(",");
const engines = only ? all.filter(([n]) => only.includes(n)) : all;

let siteUrl = "";
let wallet = { port: 0, close: () => {} };

beforeAll(async () => {
  buildExamples();
  wallet = await slowWallet();
  const port = await freePort();
  siteUrl = `http://localhost:${port}`;
  await spawnServer(["examples/demo-dapp/dist/server.mjs", String(port)], siteUrl + "/");
});
afterAll(() => {
  killServers();
  wallet.close();
});

describe.each(engines)("%s", (_name, type) => {
  let browser: Browser;
  let ctx: BrowserContext;
  let page: Page;
  beforeAll(async () => void (browser = await type.launch()));
  afterAll(async () => void (await browser.close()));

  /** Sign in on `chain`, then press the pay button and wait for the wallet's review. Gives back the wallet's window. */
  const review = async (chain: string, pay: string): Promise<Page> => {
    await ctx?.close();
    ({ ctx, page } = await visit(browser, `${siteUrl}/?chain=${chain}`));
    await page.waitForSelector("#connect:not([disabled])");
    await page.fill("#wallet-url", `http://localhost:${wallet.port}/`);
    const [popup] = await Promise.all([ctx.waitForEvent("page"), page.click("#connect")]);
    await popup.click("#approve");
    await page.waitForSelector('#status[data-state="connected"]', { state: "attached" });
    await page.click(pay);
    await popup.waitForSelector("#ask:not([hidden])");
    return popup;
  };
  /** What the site ended up with: the server's verdict on an answer, or the error. */
  const heard = async (): Promise<unknown> => {
    await page.waitForFunction(() => document.getElementById("result")!.textContent !== "" || document.getElementById("status")!.dataset.state === "error");
    const result = await page.textContent("#result");
    return result ? JSON.parse(result) : await page.textContent("#error");
  };
  const ways: Record<string, (popup: Page) => Promise<void>> = {
    "by hand": closeByHand,
    "by the wallet's own button": (popup) => popup.click("#close").catch(() => {}),
  };

  it.each([
    ["the XRP Ledger", "xrpl:1", "#pay-xrp", "by hand"],
    ["the XRP Ledger", "xrpl:1", "#pay-xrp", "by the wallet's own button"],
    ["XRPL EVM", "eip155:1449000", "#pay-xrp", "by hand"],
    ["Stellar", "stellar:testnet", "#pay-xlm", "by hand"],
    ["Bitcoin", "bip122:00000000da84f2bafbbc53dee25a72ae", "#pay-tbtc", "by hand"],
  ])("%s: a window closed while the payment is on its way gives the site that payment, never a no (%s, %s, %s)", async (_chain, chain, pay, way) => {
    const popup = await review(chain, pay);
    await popup.click("#approve");
    await popup.waitForFunction(() => document.title === "sending");
    await ways[way]!(popup);
    expect(await heard()).toMatchObject({ ok: true, submitted: false, hash: expect.stringMatching(/^(0x)?[0-9a-fA-F]{64}$/) });
  });

  it("a window closed before anything was approved is still the person's no", async () => {
    const popup = await review("xrpl:1", "#pay-xrp");
    await closeByHand(popup);
    expect(await heard()).toContain("user_rejected");
  });
});
