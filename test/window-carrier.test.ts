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
