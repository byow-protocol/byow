// The link carrier end to end, with no browser: a site asks through a mailbox or a return URL, a wallet core
// answers the link, and the site's SDK verifies what came back. Everything is in-process.

import { describe, expect, it, vi } from "vitest";
import { BITCOIN_TESTNET4 } from "../src/bitcoin/profile.js";
import { keySigner as bitcoinSigner } from "../src/bitcoin/signer.js";
import { bitcoinVerified } from "../src/bitcoin/verify.js";
import { bitcoinHandlers } from "../src/bitcoin/wallet.js";
import { keySigner as evmSigner } from "../src/evm/signer.js";
import { evmVerified } from "../src/evm/verify.js";
import { evmHandlers } from "../src/evm/wallet.js";
import { seal } from "../src/link.js";
import { signInText } from "../src/signin.js";
import { seedSigner as stellarSigner } from "../src/stellar/signer.js";
import { stellarVerified } from "../src/stellar/verify.js";
import { stellarHandlers } from "../src/stellar/wallet.js";
import { ByowError, ByowWallet, completeReturn, formatRequestLink, mailboxCarrier, newChallenge, parseLink, returnCarrier, verifyAccount, type Account } from "../src/index.js";
import { createMailbox } from "../src/mailbox.js";
import { answerLink, combine, createWalletCore, type AnswerStore, type WalletCore } from "../src/wallet/index.js";
import { seedSigner } from "../src/xrpl/signer.js";
import { xrplVerified, verifySignIn } from "../src/xrpl/verify.js";
import { xrplHandlers, type XrplReview } from "../src/xrpl/wallet.js";
import type { ConnectResult, SignResult } from "../src/xrpl/profile.js";
import fixtures from "./fixtures/stellar.json" with { type: "json" };
import { ME, network } from "./support/evm.js";

const SEED = "sEdTM1uX8pu2do5XvTnutH6HsouMaM2"; // the ed25519 example seed from the XRPL docs: public, holds nothing
const SITE = "https://site.example";
const CHALLENGE = "nonce_0123456789abcdef";

/** A fetch that reaches an in-process mailbox mounted at https://site.example/byow. */
function mailboxFetch(mailbox = createMailbox()): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const wait = Number(url.searchParams.get("wait"));
    const r = await mailbox.handle({
      method: init?.method ?? "GET",
      path: url.pathname.replace(/^\/byow/, ""),
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
      ...(wait > 0 ? { wait } : {}),
    });
    return new Response(r.body ?? null, { status: r.status });
  }) as typeof fetch;
}

/** A wallet's own memory of what it has answered. Two of them are two wallets. */
const store = (): AnswerStore => {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
};

function wallet(review: Partial<XrplReview> = {}, seen: { origin?: string | null; proof?: string } = {}): WalletCore {
  return createWalletCore({
    info: { name: "Test Wallet", chains: ["xrpl:1"] },
    ...xrplHandlers({
      signer: seedSigner(SEED, ["xrpl:1"]),
      network: {
        fill: async () => ({ Fee: "12", Sequence: 7, LastLedgerSequence: 4_000_100, ledgerIndex: 4_000_000 }),
        submit: async () => ({ accepted: true, engineResult: "tesSUCCESS" }),
      },
      review: {
        connect: async (v) => ((seen.origin = v.origin), (seen.proof = v.originProof), true),
        sign: async (v) => ((seen.origin = v.origin), (seen.proof = v.originProof), true),
        ...review,
      },
    }),
  });
}

describe("link through a mailbox", () => {
  it("connects with a sign-in proof the site verifies, and the wallet sees where its answer goes", async () => {
    const doFetch = mailboxFetch();
    const seen: { origin?: string | null; proof?: string } = {};
    const core = wallet({}, seen);
    let link = "";
    const site = new ByowWallet(
      mailboxCarrier({
        mailbox: `${SITE}/byow`,
        fetch: doFetch,
        onLink: (l) => {
          link = l;
          void answerLink(core, l, { fetch: doFetch }); // the user scans the QR
        },
      }),
      { profiles: [xrplVerified({ origin: SITE })] },
    );

    const r = await site.request<ConnectResult>("xrpl_connect", { chain: "xrpl:1", challenge: CHALLENGE });
    expect(r.address).toMatch(/^r/);
    expect(seen).toEqual({ origin: SITE, proof: "delivery" });
    expect(site.lastInfo).toEqual({ carrier: "link", origin: null, manifest: null, link: `${SITE}/byow` });

    // The link names the mailbox and a key, and holds nothing readable.
    const parsed = parseLink(link);
    expect(parsed.kind === "request" && parsed.mailbox?.startsWith(`${SITE}/byow/`)).toBe(true);
    expect(link).not.toContain(CHALLENGE);

    // What a server would do with the proof.
    const want = { origin: SITE, chain: "xrpl:1", challenge: CHALLENGE };
    expect(verifySignIn(r.proof!, { ...want, links: [`${SITE}/byow`] })).toMatchObject({ ok: true, address: r.address, masterKey: true, link: `${SITE}/byow` });
    expect(verifySignIn(r.proof!, want)).toEqual({ ok: false, reason: `signed over a link that sends its answer to ${SITE}/byow, where this site has not said that it takes sign-ins (links)` });
    expect(verifySignIn(r.proof!, { ...want, origin: "https://evil.example" })).toEqual({ ok: false, reason: expect.stringContaining("another origin") });
  });

  it("signs a transaction the site verifies field by field", async () => {
    const doFetch = mailboxFetch();
    const core = wallet();
    const site = new ByowWallet(mailboxCarrier({ mailbox: `${SITE}/byow`, fetch: doFetch, onLink: (l) => void answerLink(core, l, { fetch: doFetch }) }), { profiles: [xrplVerified({ origin: SITE })] });
    const tx_json = { TransactionType: "Payment", Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", Amount: "1000000", DestinationTag: 42, SourceTag: 7 };
    const r = await site.request<SignResult>("xrpl_signTransaction", { chain: "xrpl:1", tx_json });
    expect(r.submitted).toBe(true);
    expect(r.engine_result).toBe("tesSUCCESS");
    expect(r.hash).toMatch(/^[0-9A-F]{64}$/);
  });

  it("passes a wallet's refusal back as the same error any carrier gives", async () => {
    const doFetch = mailboxFetch();
    const core = wallet({ connect: async () => false });
    const site = new ByowWallet(mailboxCarrier({ mailbox: `${SITE}/byow`, fetch: doFetch, onLink: (l) => void answerLink(core, l, { fetch: doFetch }) }), { profiles: [xrplVerified({ origin: SITE })] });
    await expect(site.request("xrpl_connect", { chain: "xrpl:1" })).rejects.toMatchObject({ code: "user_rejected" });
  });

  it("a mailbox that swaps the answer for the request is caught: boxes are bound to their direction", async () => {
    const mailbox = createMailbox();
    const real = mailboxFetch(mailbox);
    let stolen = "";
    const evil: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "PUT") stolen = JSON.parse(String(init.body)).box;
      if (url.includes("/response") && (init?.method ?? "GET") === "GET") return new Response(JSON.stringify({ box: stolen }), { status: 200 });
      return real(input, init);
    }) as typeof fetch;
    const site = new ByowWallet(mailboxCarrier({ mailbox: `${SITE}/byow`, fetch: evil, onLink: () => {} }), { profiles: [xrplVerified({ origin: SITE })] });
    await expect(site.request("xrpl_connect", { chain: "xrpl:1" })).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("refuses an expired link without asking the user", async () => {
    const doFetch = mailboxFetch();
    let asked = false;
    const core = wallet({ connect: async () => ((asked = true), true) });
    let late: Promise<unknown> = Promise.resolve();
    const site = new ByowWallet(
      mailboxCarrier({ mailbox: `${SITE}/byow`, fetch: doFetch, onLink: (l) => (late = answerLink(core, l, { fetch: doFetch, now: () => Date.now() + 3_600_000 })) }),
      { profiles: [xrplVerified({ origin: SITE })] },
    );
    await expect(site.request("xrpl_connect", { chain: "xrpl:1" })).rejects.toMatchObject({ code: "expired" });
    await late;
    expect(asked).toBe(false);
  });

  it("a request approved after it expired is not signed and not submitted: by then the site has reported failure", async () => {
    let now = Date.now();
    const signTx = vi.fn(seedSigner(SEED).signTx);
    const submit = vi.fn(async () => ({ accepted: true }));
    const late = async () => ((now += 3_600_000), true); // the phone sat on the table for an hour, then: approve
    const core = createWalletCore({
      info: { name: "W", chains: ["xrpl:1"] },
      ...xrplHandlers({
        signer: { ...seedSigner(SEED), signTx },
        network: { fill: async () => ({ Fee: "12", Sequence: 7, LastLedgerSequence: 4_000_100, ledgerIndex: 4_000_000 }), submit },
        review: { connect: late, sign: late },
        now: () => now,
      }),
    });
    const pay = { TransactionType: "Payment", Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", Amount: "1000000" };
    for (const [method, params] of [["xrpl_signTransaction", { chain: "xrpl:1", tx_json: pay }], ["xrpl_connect", { chain: "xrpl:1", challenge: CHALLENGE }]] as const) {
      const link = formatRequestLink({ request: { jsonrpc: "2.0", id: "late", method, params }, returnUrl: `${SITE}/return`, expires: Math.floor(now / 1000) + 600 });
      const a = await answerLink(core, link, { now: () => now });
      expect(a.response, method).toMatchObject({ error: { code: 4302 } });
    }
    expect(signTx).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  /** `fail` decides which requests never get through. */
  const flaky = (fail: (method: string, url: string, n: number) => boolean | number) => {
    const real = mailboxFetch();
    const count = new Map<string, number>();
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${new URL(String(input)).pathname.split("/").at(-1)}`;
      const n = (count.get(key) ?? 0) + 1;
      count.set(key, n);
      const f = fail(init?.method ?? "GET", key, n);
      if (f === true) throw new TypeError("Failed to fetch");
      if (typeof f === "number") {
        if (f === 1) await real(input, init); // it arrived, and the reply was lost
        if (f === 1) throw new TypeError("Failed to fetch");
        return new Response(null, { status: f });
      }
      return real(input, init);
    }) as typeof fetch;
  };
  const over = (doFetch: typeof fetch, o: { core?: WalletCore; signal?: AbortSignal; timeoutMs?: number } = {}) => {
    let answered: Promise<unknown> = Promise.resolve();
    const site = new ByowWallet(
      mailboxCarrier({ mailbox: `${SITE}/byow`, fetch: doFetch, retryMs: 5, ...(o.signal ? { signal: o.signal } : {}), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), onLink: (l) => void (answered = answerLink(o.core ?? wallet(), l, { fetch: doFetch, retryMs: 5 }).catch((e: unknown) => e)) }),
      { profiles: [xrplVerified({ origin: SITE })] },
    );
    return { site, answered: () => answered };
  };

  it("survives a dropped connection on either side, because the user may already have approved", async () => {
    // The site loses three polls, the wallet loses two attempts to answer, one of them after the mailbox had stored it.
    for (const doFetch of [flaky((m, k, n) => k === "GET response" && n <= 3), flaky((m, k, n) => k === "POST response" && n <= 2), flaky((m, k, n) => (k === "POST response" && n === 1 ? 1 : false)), flaky((m, k, n) => (k.endsWith("response") && n === 1 ? 502 : false))]) {
      const { site, answered } = over(doFetch);
      await expect(site.request("xrpl_connect", { chain: "xrpl:1", challenge: CHALLENGE })).resolves.toMatchObject({ address: expect.stringMatching(/^r/) });
      expect(await answered()).toMatchObject({ delivered: "mailbox" });
    }
  });

  it("gives up with the protocol's own errors, never a raw network exception", async () => {
    const down = over(flaky(() => true));
    await expect(down.site.request("xrpl_connect", { chain: "xrpl:1" })).rejects.toMatchObject({ code: "internal", message: "The mailbox could not be reached." });
    const unanswered = over(flaky((m, k) => k.endsWith("response")), { timeoutMs: 100 });
    await expect(unanswered.site.request("xrpl_connect", { chain: "xrpl:1" })).rejects.toMatchObject({ code: "timeout" });
    expect(await unanswered.answered()).toMatchObject({ code: "internal" }); // the wallet's user is told the answer reached nobody
  });

  it("another wallet cannot answer a link that has been answered, nor see what was asked", async () => {
    const doFetch = mailboxFetch();
    let link = "";
    const site = new ByowWallet(mailboxCarrier({ mailbox: `${SITE}/byow`, fetch: doFetch, onLink: (l) => ((link = l), void answerLink(wallet(), l, { fetch: doFetch, answers: store() })) }), { profiles: [xrplVerified({ origin: SITE })] });
    await site.request("xrpl_connect", { chain: "xrpl:1" });
    await expect(answerLink(wallet(), link, { fetch: doFetch, answers: store() })).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(/answered already/) });
  });

  it("two people's wallets on one link: the second to answer is told that the site has its answer", async () => {
    const doFetch = mailboxFetch();
    let link = "";
    const site = new ByowWallet(mailboxCarrier({ mailbox: `${SITE}/byow`, fetch: doFetch, onLink: (l) => (link = l) }), { profiles: [xrplVerified({ origin: SITE })] });
    const connected = site.request("xrpl_connect", { chain: "xrpl:1" });
    await vi.waitFor(() => expect(link).not.toBe(""));
    let approve = (_: boolean) => {};
    const slow = answerLink(wallet({ connect: () => new Promise((res) => (approve = res)) }), link, { fetch: doFetch, retryMs: 1, answers: store() });
    await answerLink(wallet(), link, { fetch: doFetch, answers: store() });
    await connected;
    approve(true);
    await expect(slow).rejects.toMatchObject({ code: "expired", message: expect.stringContaining("no longer waiting") });
  });

  it("a limit that no timer can hold still gives a link a wallet can read", async () => {
    // It used to say that it ends at "Infinity", which no wallet takes for a time, and then the site waited for ever.
    const doFetch = mailboxFetch();
    let link = "";
    const site = new ByowWallet(mailboxCarrier({ mailbox: `${SITE}/byow`, fetch: doFetch, timeoutMs: Infinity, onLink: (l) => (link = l) }), { profiles: [xrplVerified({ origin: SITE })] });
    const connected = site.request("xrpl_connect", { chain: "xrpl:1" });
    await vi.waitFor(() => expect(link).not.toBe(""));
    const days = ((parseLink(link) as { expires: number }).expires - Date.now() / 1000) / 86_400;
    expect(days).toBeGreaterThan(24.8);
    expect(days).toBeLessThan(24.9);
    await answerLink(wallet(), link, { fetch: doFetch, answers: store() });
    await expect(connected).resolves.toMatchObject({ address: expect.stringMatching(/^r/) });
  });

  it("stops at once when the site aborts", async () => {
    const ac = new AbortController();
    const { site } = over(((input: RequestInfo | URL, init?: RequestInit) => (init?.signal?.aborted ? Promise.reject(init.signal.reason) : mailboxFetch()(input, init))) as typeof fetch, { core: wallet({ connect: () => new Promise(() => {}) }), signal: ac.signal });
    const p = site.request("xrpl_connect", { chain: "xrpl:1" });
    ac.abort(new Error("the user closed the dialog"));
    await expect(p).rejects.toThrow("the user closed the dialog");
  });
});

describe("link through a return URL (same device, no server)", () => {
  const RETURN = `${SITE}/return`;

  /** The wallet page: answers the link it was opened with and navigates back, where the return page finishes. */
  const walletTab = (core: WalletCore, referrer = `${SITE}/checkout`) => (url: string) =>
    void answerLink(core, url, { referrer }).then((a) => {
      expect(a.delivered).toBe("return");
      expect(completeReturn({ win: { location: { href: a.returnTo! } } })).toBe(true);
    });

  it("carries the request out in the wallet's URL and the answer back in the return URL", async () => {
    const seen: { origin?: string | null; proof?: string } = {};
    const core = wallet({}, seen);
    let opened = "";
    const site = new ByowWallet(
      returnCarrier({ walletUrl: "https://wallet.example/.well-known/byow", returnUrl: RETURN, openUrl: (u) => ((opened = u), walletTab(core)(u)) }),
      { profiles: [xrplVerified({ origin: SITE })] },
    );
    const r = await site.request<ConnectResult>("xrpl_connect", { chain: "xrpl:1", challenge: CHALLENGE });
    expect(opened.startsWith("https://wallet.example/.well-known/byow#byow:")).toBe(true);
    expect(seen).toEqual({ origin: SITE, proof: "delivery" });
    const want = { origin: SITE, chain: "xrpl:1", challenge: CHALLENGE };
    expect(verifySignIn(r.proof!, { ...want, links: [RETURN] })).toMatchObject({ ok: true, link: RETURN });
    expect((r as Account).link).toBe(RETURN); // the page's own SDK knew, and says so
    // A server that has not said that it takes sign-ins by link does not, and neither does one whose links go elsewhere.
    for (const links of [undefined, [], [`${SITE}/other`], [`${RETURN}?to=https://evil.example`]]) expect(verifySignIn(r.proof!, { ...want, ...(links ? { links } : {}) })).toMatchObject({ ok: false, reason: expect.stringContaining(RETURN) });
  });

  it("a limit that no timer can hold still waits, and the link still says when it ends", async () => {
    for (const timeoutMs of [Infinity, 30 * 24 * 3600 * 1000]) {
      let link = "";
      const asked = new ByowWallet(returnCarrier({ walletUrl: "https://wallet.example/", returnUrl: RETURN, openUrl: (u) => (link = u), timeoutMs }), { profiles: [xrplVerified({ origin: SITE })] }).request("xrpl_connect", { chain: "xrpl:1" });
      const sofar = await Promise.race([asked.then(() => "answered", (e: ByowError) => e.code), new Promise((r) => setTimeout(() => r("waiting"), 60))]);
      expect(sofar, String(timeoutMs)).toBe("waiting");
      const days = ((parseLink(link) as { expires: number }).expires - Date.now() / 1000) / 86_400;
      expect(days).toBeGreaterThan(24.8);
      expect(days).toBeLessThan(24.9);
      walletTab(wallet())(link);
      await expect(asked).resolves.toMatchObject({ address: expect.stringMatching(/^r/) });
    }
  });

  it("a wallet refuses a link one site made to answer to another", async () => {
    const core = wallet();
    const link = await new Promise<string>((resolve) => {
      void new ByowWallet(returnCarrier({ walletUrl: "https://wallet.example/", returnUrl: RETURN, openUrl: resolve, timeoutMs: 50 }), { profiles: [xrplVerified({ origin: SITE })] })
        .request("xrpl_connect", { chain: "xrpl:1" })
        .catch(() => {});
    });
    await expect(answerLink(core, link, { referrer: "https://phish.example/page" })).rejects.toMatchObject({ code: "site_not_allowed" });
  });

  it("an answer to this request that is not a valid message fails now, not at the timeout", async () => {
    const site = new ByowWallet(
      returnCarrier({
        walletUrl: "https://wallet.example/",
        returnUrl: RETURN,
        timeoutMs: 30_000,
        openUrl: (url) => {
          const link = parseLink(url);
          const id = link.kind === "request" ? link.request!.id : "";
          const answer = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result: 1, error: { code: 4001, message: "both" } })).toString("base64url");
          setTimeout(() => completeReturn({ win: { location: { href: `${RETURN}#byow:v=0.2&a=${answer}` } } }), 10);
        },
      }),
      { profiles: [xrplVerified({ origin: SITE })] },
    );
    const t0 = Date.now();
    await expect(site.request("xrpl_connect", { chain: "xrpl:1" })).rejects.toMatchObject({ code: "invalid_response" });
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("an answer for some other request is ignored, and the site times out rather than believing it", async () => {
    const core = wallet();
    const other = new ByowWallet(returnCarrier({ walletUrl: "https://wallet.example/", returnUrl: RETURN, openUrl: walletTab(core) }), { profiles: [xrplVerified({ origin: SITE })] });
    const waiting = new ByowWallet(returnCarrier({ walletUrl: "https://wallet.example/", returnUrl: RETURN, openUrl: () => {}, timeoutMs: 150 }), { profiles: [xrplVerified({ origin: SITE })] });
    const pending = waiting.request("xrpl_connect", { chain: "xrpl:1" });
    await other.request("xrpl_connect", { chain: "xrpl:1" }); // its answer is broadcast to every listening tab
    await expect(pending).rejects.toBeInstanceOf(ByowError);
    await expect(pending).rejects.toMatchObject({ code: "timeout" });
  });
});

// ---------------------------------------------------------------------------------------------
// What an independent review found in this carrier in December 2026. Each was shown to work before it was fixed.

describe("SECURITY: a sign-in made over a link says so, in every family", () => {
  const KEY = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318"; // published: holds nothing
  const CHAINS = ["xrpl:1", "eip155:1449000", "stellar:testnet", BITCOIN_TESTNET4];
  const yes = { connect: async () => true, sign: async () => true };
  const core = createWalletCore({
    info: { name: "All", chains: CHAINS },
    ...combine(
      xrplHandlers({ signer: seedSigner(SEED), network: { fill: async () => ({ Fee: "12", Sequence: 7, LastLedgerSequence: 5000, ledgerIndex: 4900 }) }, review: yes }),
      evmHandlers({ signer: evmSigner("0x" + KEY, ["eip155:1449000"]), network, review: yes }),
      stellarHandlers({ signer: stellarSigner(fixtures.keys.me.seed), review: yes }),
      bitcoinHandlers({ signer: bitcoinSigner(KEY), review: yes }),
    ),
  });
  const profiles = (links?: string[]) => [xrplVerified, evmVerified, stellarVerified, bitcoinVerified].map((p) => p({ origin: SITE, ...(links ? { links } : {}) }));
  const asked = async (method: string, params: object, to: { returnUrl?: string; mailbox?: string }) => {
    const request = { jsonrpc: "2.0" as const, id: "r1", method, params: params as Record<string, unknown> };
    if (!to.mailbox) return (await answerLink(core, formatRequestLink({ request, returnUrl: to.returnUrl! }), { answers: store() })).response as any;
    const key = crypto.getRandomValues(new Uint8Array(32));
    const box = await seal(key, "request", request);
    const doFetch = (async (_u: unknown, init?: RequestInit) => (init?.method === "POST" ? new Response(null, { status: 204 }) : new Response(JSON.stringify({ box })))) as typeof fetch;
    return (await answerLink(core, formatRequestLink({ mailbox: `${to.mailbox}/${"c".repeat(24)}`, key }), { fetch: doFetch, answers: store() })).response as any;
  };

  it.each(CHAINS)("%s: refused by a server that has not listed the address, whoever made the link", async (chain) => {
    const challenge = newChallenge();
    const method = { xrpl: "xrpl_connect", eip155: "eip155_connect", stellar: "stellar_connect", bip122: "bip122_connect" }[chain.split(":")[0]!]!;
    // Somebody else's links, all of which "send the answer to" this site: to a page of it that redirects, and to a mailbox that anybody can use.
    for (const to of [{ returnUrl: `${SITE}/go?to=https://evil.example` }, { mailbox: `${SITE}/byow` }, { mailbox: SITE }, { returnUrl: `${SITE}/` }]) {
      const { result } = await asked(method, { chain, challenge }, to);
      const account = { chain, ...result };
      const at = new URL(to.mailbox ?? to.returnUrl!).href;
      expect(await verifyAccount(account, { profiles: profiles(), chains: CHAINS, challenge }), at).toMatchObject({ ok: false, reason: expect.stringContaining("signed over a link") });
      expect((await verifyAccount(account, { profiles: profiles([`${SITE}/return`]), chains: CHAINS, challenge })).ok, at).toBe(false);
      // And taken by one that has, which is told that it was a link.
      expect(await verifyAccount(account, { profiles: profiles([`${SITE}/return`, at]), chains: CHAINS, challenge }), at).toMatchObject({ ok: true, account: { link: at } });
    }
    // One made on the site itself needs no list, and says nothing of a link.
    const own = (await core.handle({ jsonrpc: "2.0", id: "1", method, params: { chain, challenge } }, { origin: SITE, originProof: "browser", carrier: "window" })).response as any;
    const check = await verifyAccount({ chain, ...own.result }, { profiles: profiles(), chains: CHAINS, challenge });
    expect(check).toMatchObject({ ok: true });
    expect(check.ok && check.account.link).toBeUndefined();
  });

  it("a mailbox on another host is listed by its address, and is not one of the site's own origins", async () => {
    const challenge = newChallenge();
    const { result } = await asked("eip155_connect", { chain: "eip155:1449000", challenge }, { mailbox: "https://mailbox.example/byow" });
    const check = (o: object) => verifyAccount({ chain: "eip155:1449000", ...result }, { profiles: [evmVerified({ origin: SITE, ...o })], chains: CHAINS, challenge });
    expect((await check({})).ok).toBe(false);
    expect(await check({ links: ["https://mailbox.example/byow"] })).toMatchObject({ ok: true });
  });

  it("nor can one be had by asking for a message, or for a login that has no room to say it", async () => {
    const text = (link?: string) => signInText({ origin: SITE, blockchain: "Ethereum", address: ME, reference: "1449000", challenge: "nonce0123456789abcdef", issuedAt: new Date().toISOString(), ...(link ? { link } : {}) });
    const to = { returnUrl: `${SITE}/go` };
    const sign = (message: string) => asked("personal_sign", { chain: "eip155:1449000", message }, to);
    expect((await sign(text())).error).toMatchObject({ code: -32602, message: expect.stringContaining("by link") });
    expect((await sign(text(`${SITE}/go`))).error).toBeUndefined(); // it says what it is
    expect((await sign("an ordinary message")).error).toBeUndefined();
    expect((await asked("stellar_signTransaction", { chain: "stellar:testnet", xdr: fixtures.logins["site.example"] }, to)).error).toMatchObject({ code: 4301 });
  });
});

describe("SECURITY: one link, one payment", () => {
  const PAY = { TransactionType: "Payment", Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", Amount: "1000000" };
  /** A wallet that counts what it submits. */
  const paying = () => {
    const submit = vi.fn(async () => ({ accepted: true }));
    let sequence = 7;
    const sign = vi.fn(async () => true);
    const core = createWalletCore({ info: { name: "W", chains: ["xrpl:1"] }, ...xrplHandlers({ signer: seedSigner(SEED), network: { fill: async () => ({ Fee: "12", Sequence: sequence++, LastLedgerSequence: 5000, ledgerIndex: 4900 }), submit }, review: { connect: async () => true, sign } }) });
    return { core, submit, sign };
  };

  it("a payment whose answer was lost is not made again when the user scans again: they get the same answer sent", async () => {
    const real = mailboxFetch();
    let down = true;
    const doFetch = ((u: RequestInfo | URL, init?: RequestInit) => (down && init?.method === "POST" ? Promise.reject(new TypeError("Failed to fetch")) : real(u, init))) as typeof fetch;
    const { core, submit, sign } = paying();
    const answers = store();
    let link = "";
    const site = new ByowWallet(mailboxCarrier({ mailbox: `${SITE}/byow`, fetch: doFetch, retryMs: 5, onLink: (l) => (link = l) }), { profiles: [xrplVerified({ origin: SITE })] });
    const paid = site.request("xrpl_signTransaction", { chain: "xrpl:1", tx_json: PAY });
    await vi.waitFor(() => expect(link).not.toBe(""));
    await expect(answerLink(core, link, { fetch: doFetch, retryMs: 1, answers })).rejects.toMatchObject({ code: "internal" }); // the user sees that it did not arrive
    down = false;
    expect(await answerLink(core, link, { fetch: doFetch, retryMs: 1, answers })).toMatchObject({ again: true, delivered: "mailbox" });
    await expect(paid).resolves.toMatchObject({ submitted: true });
    expect([submit.mock.calls.length, sign.mock.calls.length]).toEqual([1, 1]);
    expect(await answerLink(core, link, { fetch: doFetch, retryMs: 1, answers })).toMatchObject({ again: true }); // and a third time
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("the same for a return URL; a refusal that the site has heard is final too, and nothing is remembered after the link has expired", async () => {
    const { core, submit, sign } = paying();
    let now = Date.now();
    const o = { answers: store(), now: () => now };
    const link = (id: string) => `https://wallet.example/${formatRequestLink({ request: { jsonrpc: "2.0", id, method: "xrpl_signTransaction", params: { chain: "xrpl:1", tx_json: PAY } }, returnUrl: `${SITE}/return`, expires: Math.floor(now / 1000) + 600 }, "https://wallet.example/").split("wallet.example/")[1]}`;
    const one = link("one");
    const first = await answerLink(core, one, o);
    expect(await answerLink(core, one, o)).toEqual({ ...first, again: true });
    expect(submit).toHaveBeenCalledTimes(1);
    await answerLink(core, link("two"), o); // another request is another payment
    expect(submit).toHaveBeenCalledTimes(2);
    sign.mockResolvedValueOnce(false);
    const three = link("three");
    expect((await answerLink(core, three, o)).response).toMatchObject({ error: { code: 4001 } });
    expect(await answerLink(core, three, o)).toMatchObject({ again: true, response: { error: { code: 4001 } } }); // the site has moved on: a payment now is one nobody waits for
    expect(submit).toHaveBeenCalledTimes(2);
    now += 3_600_000;
    expect((await answerLink(core, one, o)).response).toMatchObject({ error: { code: 4302 } });
  });

  /** A wallet whose reviews stay open until the test presses a button. Windows of one wallet share `answers`. */
  const patient = (answers: AnswerStore, submit = vi.fn(async () => ({ accepted: true }))) => {
    const reviews: ((yes: boolean) => void)[] = [];
    let sequence = 7;
    const core = createWalletCore({
      info: { name: "W", chains: ["xrpl:1"] },
      onError: () => {},
      ...xrplHandlers({ signer: seedSigner(SEED), network: { fill: async () => ({ Fee: "12", Sequence: sequence++, LastLedgerSequence: 5000, ledgerIndex: 4900 }), submit }, review: { connect: async () => true, sign: () => new Promise<boolean>((res) => reviews.push(res)) } }),
    });
    const open = (link: string, doFetch?: typeof fetch) => answerLink(core, link, { answers, retryMs: 1, ...(doFetch ? { fetch: doFetch } : {}) });
    const asked = (n: number) => vi.waitFor(() => expect(reviews).toHaveLength(n));
    return { core, submit, reviews, open, asked };
  };
  const payLink = (id: string, over: object = {}) => formatRequestLink({ request: { jsonrpc: "2.0", id, method: "xrpl_signTransaction", params: { chain: "xrpl:1", tx_json: PAY } }, returnUrl: `${SITE}/return`, ...over });
  const atMailbox = async () => {
    const doFetch = mailboxFetch();
    let link = "";
    const site = new ByowWallet(mailboxCarrier({ mailbox: `${SITE}/byow`, fetch: doFetch, retryMs: 5, onLink: (l) => (link = l) }), { profiles: [xrplVerified({ origin: SITE })] });
    const paid = site.request("xrpl_signTransaction", { chain: "xrpl:1", tx_json: PAY });
    paid.catch(() => {});
    await vi.waitFor(() => expect(link).not.toBe(""));
    return { doFetch, link, paid };
  };

  it("one tap delivered twice, as phones do, is one request: one review, one payment, and the site hears about the payment", async () => {
    const { doFetch, link, paid } = await atMailbox();
    const w = patient(store());
    const both = [w.open(link, doFetch), w.open(link, doFetch)];
    await w.asked(1);
    both.push(w.open(link, doFetch)); // and a person who scans again while it is on the screen
    await new Promise((r) => setTimeout(r, 20));
    expect(w.reviews).toHaveLength(1);
    w.reviews[0]!(true);
    const [first, second, third] = await Promise.all(both);
    expect(first).toMatchObject({ delivered: "mailbox", response: { result: { submitted: true } } });
    for (const again of [second, third]) expect(again).toEqual({ ...first, again: true });
    await expect(paid).resolves.toMatchObject({ submitted: true });
    expect(w.submit).toHaveBeenCalledTimes(1);
  });

  it("two windows of one wallet, both showing it: whichever is approved first pays, and the other sends the same answer", async () => {
    const { doFetch, link, paid } = await atMailbox();
    const answers = store();
    const [a, b] = [patient(answers), patient(answers)];
    const [inA, inB] = [a.open(link, doFetch), b.open(link, doFetch)];
    await Promise.all([a.asked(1), b.asked(1)]);
    a.reviews[0]!(true);
    const first = await inA;
    b.reviews[0]!(true);
    expect(await inB).toMatchObject({ again: true, response: first.response });
    expect([a.submit.mock.calls.length, b.submit.mock.calls.length]).toEqual([1, 0]);
    await expect(paid).resolves.toMatchObject({ submitted: true });
  });

  it("a no that the site has heard stands, whatever another window is told afterwards", async () => {
    const answers = store();
    const [a, b] = [patient(answers), patient(answers)];
    const link = payLink("no");
    const [inA, inB] = [a.open(link), b.open(link)];
    await Promise.all([a.asked(1), b.asked(1)]);
    a.reviews[0]!(false);
    const no = await inA;
    expect(no.response).toMatchObject({ error: { code: 4001 } });
    b.reviews[0]!(true);
    expect(await inB).toMatchObject({ again: true, response: no.response });
    expect(b.submit).not.toHaveBeenCalled();
  });

  it("while one window is paying, another can neither pay nor say no", async () => {
    const answers = store();
    let sent = (_: { accepted: boolean }) => {};
    const a = patient(answers, vi.fn(() => new Promise<{ accepted: boolean }>((res) => (sent = res))));
    const [b, c] = [patient(answers), patient(answers)];
    const link = payLink("slow");
    const [inA, inB, inC] = [a, b, c].map((w) => w.open(link));
    await Promise.all([a.asked(1), b.asked(1), c.asked(1)]);
    a.reviews[0]!(true);
    await vi.waitFor(() => expect(a.submit).toHaveBeenCalled()); // on its way, and no answer yet
    b.reviews[0]!(true);
    c.reviews[0]!(false);
    for (const other of [inB, inC]) await expect(other).rejects.toMatchObject({ code: "busy", message: expect.stringContaining("another window") });
    await expect(patient(answers).open(link)).rejects.toMatchObject({ code: "busy" }); // and one that is opened now is not even shown
    sent({ accepted: true });
    expect(await inA).toMatchObject({ delivered: "return", response: { result: { submitted: true } } });
    expect([b.submit.mock.calls.length, c.submit.mock.calls.length]).toEqual([0, 0]);
  });

  it("a wallet that is busy with something else says so to its user, and the link stays good", async () => {
    const { doFetch, link, paid } = await atMailbox();
    const w = patient(store());
    const other = w.open(payLink("other"));
    await w.asked(1);
    await expect(w.open(link, doFetch)).rejects.toMatchObject({ code: "busy", message: expect.stringContaining("open this link again") });
    w.reviews[0]!(true);
    await other;
    const now = w.open(link, doFetch);
    await w.asked(2);
    w.reviews[1]!(true);
    expect(await now).toMatchObject({ delivered: "mailbox" });
    await expect(paid).resolves.toMatchObject({ submitted: true }); // the site was never told "busy"
  });

  it("nothing is used up by a no that never arrived, or a signature that failed", async () => {
    const { doFetch: real, link, paid } = await atMailbox();
    let down = true;
    const doFetch = ((u: RequestInfo | URL, init?: RequestInit) => (down && init?.method === "POST" ? Promise.reject(new TypeError("Failed to fetch")) : real(u, init))) as typeof fetch;
    const w = patient(store());
    const no = w.open(link, doFetch);
    await w.asked(1);
    w.reviews[0]!(false);
    await expect(no).rejects.toMatchObject({ code: "internal" }); // the site has not heard it
    down = false;
    const yes = w.open(link, doFetch);
    await w.asked(2);
    w.reviews[1]!(true);
    expect((await yes).again).toBeUndefined();
    await expect(paid).resolves.toMatchObject({ submitted: true });
    // The key could not be used, and the link has nobody to tell: the user can try again.
    const good = seedSigner(SEED);
    const signTx = vi.fn(good.signTx).mockRejectedValueOnce(new Error("the device was unplugged"));
    const core = createWalletCore({ info: { name: "W", chains: ["xrpl:1"] }, onError: () => {}, ...xrplHandlers({ signer: { ...good, signTx }, network: { fill: async () => ({ Fee: "12", Sequence: 7, LastLedgerSequence: 5000, ledgerIndex: 4900 }), submit: async () => ({ accepted: true }) }, review: { connect: async () => true, sign: async () => true } }) });
    const o = { answers: store() };
    const invoice = formatRequestLink({ request: { jsonrpc: "2.0", id: "i", method: "xrpl_signTransaction", params: { chain: "xrpl:1", tx_json: PAY } } });
    expect(await answerLink(core, invoice, o)).toMatchObject({ delivered: "none", response: { error: { code: -32603 } } });
    const second = await answerLink(core, invoice, o);
    expect(second).toMatchObject({ delivered: "none", response: { result: { submitted: true } } });
    expect(await answerLink(core, invoice, o)).toEqual({ ...second, again: true }); // an invoice is paid once
  });

  it("a payment that the network did not take, over a link with nowhere else to send it, is not reported as done", async () => {
    const submit = vi.fn(async () => ({ accepted: false }));
    const w = patient(store(), submit);
    const invoice = formatRequestLink({ request: { jsonrpc: "2.0", id: "i", method: "xrpl_signTransaction", params: { chain: "xrpl:1", tx_json: PAY } } });
    const first = w.open(invoice);
    await w.asked(1);
    w.reviews[0]!(true);
    await expect(first).rejects.toMatchObject({ code: "internal", message: expect.stringContaining("did not take it") });
    submit.mockResolvedValue({ accepted: true });
    const second = w.open(invoice);
    await w.asked(2);
    w.reviews[1]!(true);
    expect(await second).toMatchObject({ response: { result: { submitted: true } } });
    // With a way back it is an ordinary answer: the site has the signed transaction, and can submit it.
    submit.mockResolvedValue({ accepted: false });
    const back = w.open(payLink("back"));
    await w.asked(3);
    w.reviews[2]!(true);
    expect(await back).toMatchObject({ delivered: "return", response: { result: { submitted: false, tx_blob: expect.any(String) } } });
  });

  it("works where a page may keep nothing, and with what it finds there damaged", async () => {
    const { core, submit } = paying();
    const link = formatRequestLink({ request: { jsonrpc: "2.0", id: "x", method: "xrpl_signTransaction", params: { chain: "xrpl:1", tx_json: PAY } }, returnUrl: `${SITE}/return` });
    const full: AnswerStore = { getItem: () => "{not json", setItem: () => { throw new Error("QuotaExceededError"); } };
    expect(await answerLink(core, link, { answers: full })).toMatchObject({ delivered: "return" });
    expect(submit).toHaveBeenCalledTimes(1);
  });
});

describe("the wallet's side of a link, against what is out there", () => {
  it("follows no redirect away from the origin it named to the user, and tells the user what went wrong in words", async () => {
    const inits: RequestInit[] = [];
    const doFetch = (async (_u: unknown, init: RequestInit) => (inits.push(init), Promise.reject(new TypeError("Failed to fetch")))) as typeof fetch;
    const link = formatRequestLink({ mailbox: `${SITE}/byow/${"c".repeat(24)}`, key: new Uint8Array(32) });
    await expect(answerLink(wallet(), link, { fetch: doFetch, answers: store() })).rejects.toMatchObject({ code: "internal", message: expect.stringContaining("mailbox cannot be reached") });
    expect(inits[0]!.redirect).toBe("error");
    // And when it answers.
    let box = "";
    const key = new Uint8Array(32);
    box = await seal(key, "request", { jsonrpc: "2.0", id: "1", method: "xrpl_connect", params: { chain: "xrpl:1" } });
    const posts: RequestInit[] = [];
    let busy = 2;
    const ok = (async (_u: unknown, init: RequestInit) => (init.method === "POST" ? (posts.push(init), new Response(null, { status: busy-- > 0 ? 429 : 204 })) : new Response(JSON.stringify({ box })))) as typeof fetch;
    expect(await answerLink(wallet(), formatRequestLink({ mailbox: `${SITE}/byow/${"d".repeat(24)}`, key }), { fetch: ok, retryMs: 1, answers: store() })).toMatchObject({ delivered: "mailbox" }); // a mailbox that is busy is asked again
    expect(posts.map((p) => p.redirect)).toEqual(["error", "error", "error"]);
  });

  it("holds a return URL to the page that sent the user, with a mailbox beside it or not, and takes an app for no page at all", async () => {
    const request = { jsonrpc: "2.0" as const, id: "1", method: "byow_info", params: {} };
    const direct = formatRequestLink({ request, returnUrl: `${SITE}/return` });
    const both = formatRequestLink({ mailbox: `https://mailbox.example/${"c".repeat(24)}`, key: new Uint8Array(32), returnUrl: `${SITE}/return` });
    const from = (link: string, referrer: string) => answerLink(wallet(), link, { referrer, answers: store(), fetch: (async () => new Response(null, { status: 404 })) as typeof fetch }).then(() => "answered", (e: ByowError) => e.code);
    for (const link of [direct, both]) expect(await from(link, "https://phish.example/")).toBe("site_not_allowed");
    expect(await from(both, `${SITE}/shop`)).toBe("bad_request"); // allowed, and then the mailbox had nothing
    for (const referrer of ["android-app://com.example.mail/", "", "not a url", `${SITE}/`]) expect(await from(direct, referrer), referrer).toBe("answered");
  });
});

describe("the site's side of a mailbox that misbehaves", () => {
  const real = async () => {
    const mailbox = mailboxFetch();
    const core = wallet();
    return { mailbox, onLink: (l: string) => void answerLink(core, l, { fetch: mailbox, answers: store() }) };
  };
  const site = (o: Partial<Parameters<typeof mailboxCarrier>[0]>) => new ByowWallet(mailboxCarrier({ mailbox: `${SITE}/byow`, retryMs: 5, onLink: () => {}, ...o }), { profiles: [xrplVerified({ origin: SITE })] });

  it("gives up on one that never says anything when the request has expired", async () => {
    const silent = (async (_u: unknown, init?: RequestInit) => (init?.method === "PUT" ? new Response(null, { status: 201 }) : new Promise((_, no) => init!.signal!.addEventListener("abort", () => no(init!.signal!.reason))))) as typeof fetch;
    const t0 = Date.now();
    await expect(site({ fetch: silent, timeoutMs: 120 }).request("xrpl_connect", { chain: "xrpl:1" })).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("asks again when the connection drops in the middle of the answer", async () => {
    const { mailbox, onLink } = await real();
    let cut = 2;
    const half = (async (u: RequestInfo | URL, init?: RequestInit) => {
      const r = await mailbox(u, init);
      return r.status === 200 && String(u).includes("/response") && cut-- > 0 ? new Response('{"box":"abc', { status: 200 }) : r;
    }) as typeof fetch;
    await expect(site({ fetch: half, onLink }).request("xrpl_connect", { chain: "xrpl:1" })).resolves.toMatchObject({ address: expect.stringMatching(/^r/) });
  });

  it("does not hammer one that cannot hold a call open", async () => {
    let polls = 0;
    const quick = (async (_u: unknown, init?: RequestInit) => (init?.method === "PUT" ? new Response(null, { status: 201 }) : (polls++, new Response(null, { status: 204 })))) as typeof fetch;
    await expect(site({ fetch: quick, timeoutMs: 300, retryMs: 50 }).request("xrpl_connect", { chain: "xrpl:1" })).rejects.toMatchObject({ code: "timeout" });
    expect(polls).toBeLessThan(10); // it was asked some twenty thousand times a second
  });
});
