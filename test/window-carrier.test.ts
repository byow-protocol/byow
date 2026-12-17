// The window carrier, site side, against the real wallet server and against wallets that misbehave. In-process, with the
// origins a browser would stamp (test/support/popup.ts). Isolation, blocked popups and COOP need a browser: test/e2e.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ByowWallet, isPlainObject, readyMessage, rpcResult, type Profile } from "../src/index.js";
import { ByowError } from "../src/protocol.js";
import { createWalletServer, type Handler } from "../src/wallet/index.js";
import { SITE, WALLET, WALLET_URL, fakeBrowser, type Popup, type WalletWindow } from "./support/popup.js";

const profile: Profile = {
  family: "test",
  methods: ["test_echo"],
  validateParams() {},
  parseResult(_m, r) {
    if (!isPlainObject(r)) throw new ByowError("invalid_response", "not an object");
    return r;
  },
};
let browser: ReturnType<typeof fakeBrowser> | undefined;
afterEach(() => browser?.restore());

const site = (o: object = {}) => new ByowWallet(WALLET_URL, { profiles: [profile], isolateOpener: false, requestTimeoutMs: 60_000, ...o });
const kit = (handlers: Record<string, Handler>) => (win: WalletWindow) => createWalletServer({ info: { name: "Kit", chains: ["test:1"] }, handlers, win: win as never }).start();
const manifest = { name: "Hand-made", versions: ["0.2"], chains: ["test:1"], methods: ["byow_info", "test_echo"] };

/** A hand-written wallet page: says ready, answers byow_info, and leaves the real request to `answer`. */
const page = (answer: (req: any, reply: (m: unknown, target?: string) => void, popup: Popup) => void) => (win: WalletWindow, popup: Popup) => {
  const reply = (m: unknown, target = SITE) => (win.opener as unknown as { postMessage(m: unknown, t: string): void }).postMessage(m, target);
  win.addEventListener("message", (e) => {
    const req = (e as MessageEvent).data;
    if (req.method === "byow_info") reply(rpcResult(req.id, manifest));
    else answer(req, reply, popup);
  });
  reply(readyMessage(), "*");
};

describe("the window carrier, in-process", () => {
  it("runs a request through the real wallet server, and pins the wallet's origin", async () => {
    browser = fakeBrowser(kit({ test_echo: (p, ctx) => ({ text: p.text, origin: ctx.origin }) }));
    const w = site();
    await expect(w.request("test_echo", { chain: "test:1", text: "hi" })).resolves.toEqual({ text: "hi", origin: SITE });
    expect(w.lastInfo).toMatchObject({ carrier: "window", origin: WALLET, manifest: { name: "Kit" } });
    expect(browser.popups[0]!.received.every((m) => m.target === WALLET)).toBe(true); // never "*"
  });

  it("a wallet's answer that is too large or not JSON fails at once, not when the user's five minutes are up", async () => {
    for (const result of [{ text: "x".repeat(300 * 1024) }, { n: 10n }, { d: new Date(0) }]) {
      browser = fakeBrowser(page((req, reply) => reply(rpcResult(req.id, result))));
      const t0 = Date.now();
      await expect(site().request("test_echo", { chain: "test:1" })).rejects.toMatchObject({ code: "invalid_response", message: expect.stringMatching(/not a valid message/) });
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(browser.popups[0]!.closed).toBe(true); // the site gave up, so nobody may approve any more (SPEC 7.7)
      browser.restore();
    }
  });

  it("ignores a malformed message that does not answer this request", async () => {
    browser = fakeBrowser(page((req, reply) => {
      reply({ jsonrpc: "2.0", id: "somebody-else", result: { n: 10n } });
      reply({ jsonrpc: "2.0", result: 1 });
      reply(rpcResult(req.id, { text: "the real answer" }));
    }));
    await expect(site().request("test_echo", { chain: "test:1" })).resolves.toEqual({ text: "the real answer" });
  });

  it("a window that is closed before it ever spoke ends the wait in about a second, as a timeout and not a refusal", async () => {
    browser = fakeBrowser((_win, popup) => void setTimeout(() => popup.close(), 50));
    const t0 = Date.now();
    await expect(site({ handshakeTimeoutMs: 20_000 }).request("test_echo", { chain: "test:1" })).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("waits as long as the site says: a limit that no timer can hold is not no wait at all, and one that is no number is the usual one", async () => {
    // A timer asked for more than 2^31-1 ms fires at once. The site gave up after 0.3 s, and shut the window on whoever was reading it.
    for (const limit of [Infinity, 30 * 24 * 3600 * 1000, NaN, 0, -1]) {
      let answer: () => void = () => {};
      // A wallet that takes a moment to load, and a person who takes one to decide.
      const slow = page((req, reply) => void (answer = () => reply(rpcResult(req.id, { text: "in time" }))));
      browser = fakeBrowser((win, popup) => void setTimeout(() => slow(win, popup), 60));
      const asked = site({ handshakeTimeoutMs: limit, requestTimeoutMs: limit }).request("test_echo", { chain: "test:1" });
      asked.catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
      expect(browser.popups[0]!.closed, String(limit)).toBe(false);
      answer();
      await expect(asked, String(limit)).resolves.toEqual({ text: "in time" });
      browser.restore();
    }
  });

  it("says which address it waited at, and what a wallet named only by its domain has to have there", async () => {
    browser = fakeBrowser(() => {}); // a page that never speaks
    const at = (url: string) => new ByowWallet(url, { profiles: [profile], isolateOpener: false, handshakeTimeoutMs: 20 }).request("test_echo", { chain: "test:1" });
    await expect(at("https://wallet.example/app")).rejects.toMatchObject({ code: "timeout", message: expect.stringMatching(/https:\/\/wallet\.example\/app never said ready.*not a BYOW wallet/) });
    await expect(at("wallet.example")).rejects.toMatchObject({ code: "timeout", message: expect.stringMatching(/nothing answers at \/\.well-known\/byow/) });
  });

  it("the site can put the wallet's window away when it is done with it, and not while it is being asked something", async () => {
    let answer: () => void = () => {};
    browser = fakeBrowser(page((req, reply) => void (answer = () => reply(rpcResult(req.id, { text: "done" })))));
    const wallet = site();
    wallet.close(); // nothing is open yet
    const asked = wallet.request("test_echo", { chain: "test:1" });
    await vi.waitFor(() => expect(browser!.popups[0]!.received.some((m) => m.data.method === "test_echo")).toBe(true));
    wallet.close();
    expect(browser.popups[0]!.closed).toBe(false);
    answer();
    await asked;
    wallet.close();
    expect(browser.popups[0]!.closed).toBe(true);
  });

  it("puts the window away when the answer does not check out: nobody should go on approving in it", async () => {
    browser = fakeBrowser(page((req, reply) => reply(rpcResult(req.id, "not an object"))));
    await expect(site().request("test_echo", { chain: "test:1" })).rejects.toMatchObject({ code: "invalid_response" });
    expect(browser.popups[0]!.closed).toBe(true);
  });

  it("opens a wallet whose address has a fragment in a new window each time: in the same one it would not load again", async () => {
    browser = fakeBrowser(kit({ test_echo: () => ({ text: "x" }) }));
    const names: unknown[] = [];
    const { open } = window;
    window.open = ((url: string, name: string, features: string) => (names.push(name), open.call(window, url, name, features))) as never;
    for (const url of [`${WALLET_URL}#app`, WALLET_URL]) {
      const w = new ByowWallet(url, { profiles: [profile], isolateOpener: false });
      for (let i = 0; i < 2; i++) await w.request("test_echo", { chain: "test:1" });
    }
    expect(new Set(names.slice(0, 2)).size).toBe(2);
    expect(new Set(names.slice(2)).size).toBe(1);
  });

  it("a window closed while the user is deciding is the user's no", async () => {
    browser = fakeBrowser(page((_req, _reply, popup) => popup.close()));
    await expect(site().request("test_echo", { chain: "test:1" })).rejects.toMatchObject({ code: "user_rejected" });
  });

  describe("a window that closes while the wallet is still busy", () => {
    /** Asks the real kit, in a wallet that signs what it is given here, or nothing, and then never hears from its network. */
    const ask = async (signed: unknown[], o: object = {}): Promise<{ answer: Promise<unknown>; popup: Popup }> => {
      let busy = false;
      browser = fakeBrowser(kit({ test_echo: (_p, ctx) => ((busy = true), signed.length && ctx.signed!(...signed), new Promise(() => {})) }));
      const answer = site(o).request("test_echo", { chain: "test:1" });
      answer.catch(() => {});
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(20);
      else await vi.waitFor(() => expect(busy).toBe(true));
      expect(busy).toBe(true);
      return { answer, popup: browser.popups[0]! };
    };

    it("gives the site what was signed, though it comes from no window and after that window is gone", async () => {
      const { answer, popup } = await ask([{ text: "signed" }]);
      popup.close();
      await expect(answer).resolves.toEqual({ text: "signed" });
    });

    it("waits a moment for it, because the site can see the window gone before the message is there", async () => {
      vi.useFakeTimers();
      try {
        for (let ms = 0; ms < 300; ms += 2) { // the site looks every 300 ms, so one of these falls between the two
          const { answer, popup } = await ask([{ text: "signed" }]);
          await vi.advanceTimersByTimeAsync(ms);
          popup.close();
          await vi.advanceTimersByTimeAsync(1000);
          await expect(answer, `closed after ${ms} ms`).resolves.toEqual({ text: "signed" });
          browser!.restore();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("is not a no when something may be on its way that the wallet cannot name", async () => {
      const { answer, popup } = await ask([undefined]);
      popup.close();
      await expect(answer).rejects.toMatchObject({ code: "internal" });
    });

    it("is the user's no when nothing was signed", async () => {
      const { answer, popup } = await ask([]);
      popup.close();
      await expect(answer).rejects.toMatchObject({ code: "user_rejected" });
    });

    it("is heard too when it is the site that gives up waiting and closes it", async () => {
      const signed = await ask([{ text: "signed" }], { requestTimeoutMs: 60 });
      await expect(signed.answer).resolves.toEqual({ text: "signed" });
      expect(signed.popup.closed).toBe(true);
      browser!.restore();
      const unsigned = await ask([], { requestTimeoutMs: 60 });
      await expect(unsigned.answer).rejects.toMatchObject({ code: "timeout" });
      expect(unsigned.popup.closed).toBe(true); // nobody may approve any more (SPEC 7.7)
    });

    it("takes nothing but that answer from a message that no window sent", async () => {
      const unsent = (data: unknown, origin = WALLET) => window.dispatchEvent(Object.assign(new Event("message"), { data, origin, source: null }));
      let id = "";
      browser = fakeBrowser(page((req) => void (id = req.id)));
      const answer = site().request("test_echo", { chain: "test:1" });
      await vi.waitFor(() => expect(id).not.toBe(""));
      unsent(rpcResult("somebody-else", { text: "another request's" }));
      unsent(rpcResult(id, { text: "another origin's" }), "https://evil.example");
      unsent(rpcResult(id, { text: "the wallet's own" }));
      await expect(answer).resolves.toEqual({ text: "the wallet's own" });

      // It cannot say ready either: that is what the wallet's origin is pinned by.
      browser.restore();
      browser = fakeBrowser(() => void setTimeout(() => unsent(readyMessage()), 0));
      await expect(site({ handshakeTimeoutMs: 60 }).request("test_echo", { chain: "test:1" })).rejects.toMatchObject({ code: "timeout" });
    });
  });

  it("refuses a wallet that answers from another origin than the URL the user gave", async () => {
    browser = fakeBrowser(kit({ test_echo: () => ({}) }), { walletOrigin: "https://lookalike.example" });
    await expect(site().request("test_echo", { chain: "test:1" })).rejects.toMatchObject({ code: "origin_mismatch" });
    expect(browser.popups[0]!.closed).toBe(true);
  });

  it("sends nothing but byow_info to a wallet whose manifest rules the request out", async () => {
    browser = fakeBrowser(kit({ test_other: () => ({}) }));
    await expect(site().request("test_echo", { chain: "test:1" })).rejects.toMatchObject({ code: "unsupported_method" });
    expect(browser.popups[0]!.received.map((m) => m.data.method)).toEqual(["byow_info"]);
  });
});
