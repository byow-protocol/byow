// End to end, in real browsers, across real origins: a site that has never heard of the wallet, a
// wallet written against the kit, and a server that believes nothing it is told.
import { chromium, firefox, webkit, type BrowserContext, type Browser, type Page, type BrowserType } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildExamples, freePort, hijacker, killServers, redirector, root, spawnServer, visit } from "./harness.js";

const all: [string, BrowserType][] = [["chromium", chromium], ["webkit", webkit], ["firefox", firefox]];
const only = process.env.E2E_ENGINES?.split(",");
const engines = only ? all.filter(([n]) => only.includes(n)) : all;
const results = { siteUrl: "", walletUrl: "" };

beforeAll(async () => {
  buildExamples();
  const [sitePort, walletPort] = [await freePort(), await freePort()];
  results.siteUrl = `http://localhost:${sitePort}`;
  results.walletUrl = `http://localhost:${walletPort}`;
  await spawnServer(["examples/demo-dapp/dist/server.mjs", String(sitePort)], results.siteUrl + "/");
  await spawnServer(["examples/static-server.mjs", "examples/toy-wallet", String(walletPort)], results.walletUrl + "/");
});
afterAll(killServers);

describe.each(engines)("%s", (name, type) => {
  let browser: Browser;
  let ctx: BrowserContext;
  let page: Page;

  beforeAll(async () => void (browser = await type.launch()));
  afterAll(async () => void (await browser.close()));
  const fresh = async (query = "") => {
    await ctx?.close();
    ({ ctx, page } = await visit(browser, results.siteUrl + "/" + query));
    await page.waitForSelector("#connect:not([disabled])");
  };
  const state = () => page.locator("#status").getAttribute("data-state");
  const connectTo = async (url: string) => {
    await page.fill("#wallet-url", url);
    const [popup] = await Promise.all([ctx.waitForEvent("page"), page.click("#connect")]);
    return popup;
  };
  const walletUrl = () => `${results.walletUrl}/?mock=1`;

  it("connects an unknown wallet, proves ownership, and pays an XRP invoice and an RLUSD invoice", async () => {
    await fresh();
    const popup = await connectTo(walletUrl());
    await popup.waitForSelector("#ask:not([hidden])");
    // The wallet shows the browser-stamped origin of the site, verbatim.
    expect(await popup.textContent("#origin")).toBe(results.siteUrl);
    expect(await popup.textContent("#rows")).toContain("Sign-in proof");
    await popup.click("#approve");

    await page.waitForSelector('#status[data-state="connected"]', { state: "attached" });
    expect(await page.textContent("#origin")).toBe(results.walletUrl); // identity = origin
    expect(await page.textContent("#claimed")).toBe("Toy Wallet"); // name = claim
    expect(await page.textContent("#me")).toMatch(/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/);
    expect(await page.locator("#status").getAttribute("data-isolation")).toBe(name === "firefox" ? "top-reachable" : "contained");

    // XRP invoice. The wallet window lingers, so this navigates it rather than opening a new one.
    await page.click("#pay-xrp");
    await popup.waitForSelector("#ask:not([hidden])");
    const xrpRows = await popup.textContent("#rows");
    expect(xrpRows).toContain("1 XRP");
    expect(xrpRows).toContain("Destination tag");
    expect(xrpRows).toContain("Source tag");
    await popup.click("#approve");
    await page.waitForFunction(() => document.getElementById("result")!.textContent!.includes("hash"));
    expect(JSON.parse((await page.textContent("#result"))!)).toMatchObject({ ok: true, submitted: false });

    // RLUSD invoice: hex currency decoded for the human, issuer always shown.
    await page.click("#pay-rlusd");
    await popup.waitForSelector("#ask:not([hidden])");
    const rlusdRows = await popup.textContent("#rows");
    expect(rlusdRows).toContain("5 RLUSD");
    expect(rlusdRows).toContain("Issuer");
    await popup.click("#approve");
    await page.waitForFunction(() => document.getElementById("result")!.textContent!.includes("hash"));
    expect(JSON.parse((await page.textContent("#result"))!).ok).toBe(true);
  });

  it("remembers the wallet for next time, as data the site stores on its own origin", async () => {
    await fresh();
    const popup = await connectTo(walletUrl());
    await popup.click("#approve");
    await page.waitForSelector('#status[data-state="connected"]', { state: "attached" });
    await page.reload();
    await page.waitForSelector("#connect:not([disabled])");
    expect(await page.locator("#remembered option").count()).toBe(1);
  });

  it("treats a rejection as the user's no, and a closed window the same", async () => {
    await fresh();
    let popup = await connectTo(walletUrl());
    await popup.waitForSelector("#ask:not([hidden])");
    await popup.click("#reject");
    await page.waitForSelector('#status[data-state="error"]', { state: "attached" });
    expect(await page.textContent("#error")).toContain("user_rejected");

    await page.waitForSelector("#connect:not([disabled])");
    popup = await connectTo(walletUrl());
    await popup.waitForSelector("#ask:not([hidden])");
    await popup.close();
    await page.waitForSelector('#status[data-state="error"]', { state: "attached" });
    expect(await page.textContent("#error")).toContain("user_rejected");
  });

  it("waits as long as the site says: a limit that no timer can hold is not no wait at all", async () => {
    // A browser's timer asked for more than 2^31-1 ms (about 24.8 days) fires at once. So a site that wanted no limit had the shortest one.
    const month = 30 * 24 * 3600 * 1000;
    for (const knobs of ["requestMs=Infinity", `requestMs=${month}`, `handshakeMs=Infinity&requestMs=${month}`]) {
      await fresh(`?${knobs}`);
      const popup = await connectTo(walletUrl());
      await popup.waitForSelector("#ask:not([hidden])");
      await page.waitForTimeout(1500);
      expect(popup.isClosed(), knobs).toBe(false);
      expect(await state(), knobs).toBe("connecting");
      await popup.click("#approve");
      await page.waitForSelector('#status[data-state="connected"]', { state: "attached" });
    }
  });

  it("refuses a hostile wallet URL without ever opening a window", async () => {
    await fresh();
    let opened = false;
    ctx.on("page", () => (opened = true));
    for (const bad of ["javascript:alert(1)", "https://trusted.example@evil.example/", "http://not-local.example/"]) {
      await page.fill("#wallet-url", bad);
      await page.click("#connect");
      await page.waitForSelector('#status[data-state="error"]', { state: "attached" });
      expect(await page.textContent("#error")).toContain("invalid_wallet_url");
      await page.waitForSelector("#connect:not([disabled])");
    }
    expect(opened).toBe(false);
  });

  it("refuses a wallet that redirected to a different origin than the one the user typed", async () => {
    await fresh();
    const r = await redirector(walletUrl());
    const popup = await connectTo(`http://localhost:${r.port}/`);
    await page.waitForSelector('#status[data-state="error"]', { state: "attached" });
    expect(await page.textContent("#error")).toContain("origin_mismatch");
    await popup.waitForEvent("close").catch(() => {}); // the SDK closes a wallet it refused
    r.close();
  });

  it("explains a URL that is not a BYOW wallet, naming the usual cause", async () => {
    await fresh("?handshakeMs=1500");
    await connectTo(results.siteUrl + "/"); // a perfectly good web page that is not a wallet
    await page.waitForSelector('#status[data-state="error"]', { state: "attached", timeout: 10_000 });
    const text = await page.textContent("#error");
    expect(text).toContain("timeout");
    expect(text).toContain("Cross-Origin-Opener-Policy");
  });

  // The headline security property. A wallet URL is arbitrary, so the window it opens in must not be able
  // to steer the site's own tab. Control case first: without isolation the hijack works in every engine.
  const hijackTest = name === "firefox" ? it.skip : it;
  it("control: with isolation OFF, a hostile wallet window takes over the site's tab", async () => {
    await fresh("?isolate=0&handshakeMs=1500");
    const evil = await hijacker();
    await connectTo(`http://localhost:${evil.port}/`);
    await page.waitForFunction(() => document.title === "PHISH", undefined, { timeout: 5000 });
    evil.close();
  });

  hijackTest("with isolation ON (default), the hostile wallet window cannot navigate the site's tab", async () => {
    await fresh("?handshakeMs=1500");
    const evil = await hijacker();
    await connectTo(`http://localhost:${evil.port}/`);
    await page.waitForSelector('#status[data-state="error"]', { state: "attached", timeout: 10_000 }); // it never speaks BYOW
    expect(await page.title()).toBe("BYOW demo site");
    expect(page.url()).toContain(results.siteUrl);
    evil.close();
  });

  it("stays isolated when the page has thrown away what was prepared, and asks a wallet with a fragment in its address twice", async () => {
    await fresh();
    await page.evaluate(() => document.querySelectorAll("iframe").forEach((f) => f.remove())); // as a framework that redraws the page does
    const popup = await connectTo(`${walletUrl()}#app`);
    await popup.waitForSelector("#ask:not([hidden])");
    await popup.click("#approve");
    await page.waitForSelector('#status[data-state="connected"]', { state: "attached" });
    expect(await page.locator("#status").getAttribute("data-isolation")).toBe(name === "firefox" ? "top-reachable" : "contained");
    const [second] = await Promise.all([ctx.waitForEvent("page"), page.click("#pay-xrp")]); // a window of its own: in the old one only the fragment would move
    await second.waitForSelector("#ask:not([hidden])");
    await second.click("#approve");
    await page.waitForFunction(() => document.getElementById("result")!.textContent !== "");
    expect(JSON.parse((await page.textContent("#result"))!)).toMatchObject({ ok: true });
  });

  // The link carrier through a return URL: no popup, no opener, no server. The wallet opens in a tab with the
  // request in its URL, and navigates back to the site's return page, which hands the answer to the asking tab.
  it("by link: signs in and pays through a return URL, with no popup", async () => {
    await fresh("?carrier=return");
    const tab = await connectTo(walletUrl());
    await tab.waitForSelector("#ask:not([hidden])");
    expect(await tab.textContent("#asker")).toBe("Your answer will be sent to"); // not "Request from": nothing stamped it
    expect(await tab.textContent("#origin")).toBe(results.siteUrl);
    expect(tab.url()).not.toContain("byow:"); // the wallet took the request out of its address bar
    await tab.click("#approve");

    // The server verified a proof whose origin the WALLET wrote: this site's, because that is where its answer went.
    await page.waitForSelector('#status[data-state="connected"]', { state: "attached" });
    expect(await page.locator("#status").getAttribute("data-carrier")).toBe("link");
    expect(await page.textContent("#origin-label")).toContain("not verified by the browser");
    expect(await page.textContent("#me")).toMatch(/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/);

    const [tab2] = await Promise.all([ctx.waitForEvent("page"), page.click("#pay-xrp")]);
    await tab2.waitForSelector("#ask:not([hidden])");
    expect(await tab2.textContent("#rows")).toContain("1 XRP");
    await tab2.click("#approve");
    await page.waitForFunction(() => document.getElementById("result")!.textContent!.includes("hash"));
    expect(JSON.parse((await page.textContent("#result"))!)).toMatchObject({ ok: true });
  });

  it("by link: a rejection in the wallet's tab reaches the site as the user's no", async () => {
    await fresh("?carrier=return");
    const tab = await connectTo(walletUrl());
    await tab.waitForSelector("#ask:not([hidden])");
    await tab.click("#reject");
    await page.waitForSelector('#status[data-state="error"]', { state: "attached" });
    expect(await page.textContent("#error")).toContain("user_rejected");
  });

  // The same page, the same handful of calls, and another kind of chain each time: nothing in the site's page code knows which.
  it.each([
    ["XRPL EVM", "eip155:1449000", /^0x[0-9a-fA-F]{40}$/, "#pay-xrp", ["1 XRP", "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "XRPL EVM Testnet"]],
    ["Stellar", "stellar:testnet", /^G[A-Z2-7]{55}$/, "#pay-xlm", ["5 XLM", "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ"]],
    ["Bitcoin", "bip122:00000000da84f2bafbbc53dee25a72ae", /^tb1q[a-z0-9]{38}$/, "#pay-tbtc", ["0.0002 tBTC", "tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7"]],
  ] as const)("signs in and pays on %s, in a popup and by link", async (_name, chain, address, pay, shown) => {
    for (const carrier of ["window", "return"]) {
      await fresh(`?chain=${chain}&carrier=${carrier}`);
      const wallet = await connectTo(walletUrl());
      await wallet.waitForSelector("#ask:not([hidden])");
      expect(await wallet.textContent("#origin")).toBe(results.siteUrl);
      await wallet.click("#approve");
      await page.waitForSelector('#status[data-state="connected"]', { state: "attached" });
      expect(await page.locator("#status").getAttribute("data-chain")).toBe(chain);
      expect(await page.textContent("#me")).toMatch(address);

      // In a popup the wallet's window is still there and is asked again. By link every request is a page of its own.
      const [asked] = carrier === "window" ? [wallet, await page.click(pay)] : await Promise.all([ctx.waitForEvent("page"), page.click(pay)]);
      await asked.waitForSelector("#ask:not([hidden])");
      const rows = (await asked.textContent("#rows"))!;
      for (const text of shown) expect(rows).toContain(text);
      await asked.click("#approve");
      await page.waitForFunction(() => document.getElementById("result")!.textContent !== "");
      expect(JSON.parse((await page.textContent("#result"))!)).toMatchObject({ ok: true, hash: expect.stringMatching(/^(0x)?[0-9a-fA-F]{64}$/) });
    }
  });

  // The fix for the engine where a popup cannot be contained. Opened by link there is no opener at all, so the
  // same hostile page that hijacks an unisolated popup has nothing to steer. Not skipped anywhere.
  it("by link: a hostile wallet page has no handle on the site's tab, in every engine", async () => {
    await fresh("?carrier=return");
    const evil = await hijacker();
    const tab = await connectTo(`http://localhost:${evil.port}/`);
    await tab.waitForLoadState();
    expect(await tab.evaluate(() => window.opener)).toBeNull();
    await page.waitForTimeout(1000); // the hijacker tries at once and again 200 ms later
    expect(await page.title()).toBe("BYOW demo site");
    expect(page.url()).toContain(results.siteUrl);
    evil.close();
  });
});

// `root` is exported for the checker suite that shares this harness.
void root;
