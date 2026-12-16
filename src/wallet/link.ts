// The link carrier, wallet side: the request arrived as a link (scanned, tapped, pasted, or in this page's
// own URL), and the answer leaves through the link's mailbox or its return URL.
// Zero dependencies. Runs in a page, a phone app, a script or an agent: anything with fetch and WebCrypto.

import { ByowError, rpcError, type RpcResponse } from "../protocol.js";
import { deliveryOf, deliveryOrigin, formatAnswerLink, hasLink, open, parseLink, seal, type RequestLink } from "../link.js";
import type { WalletCore } from "./core.js";

export interface LinkAnswer {
  /** What the wallet answered. null if it had nothing to say (the link held no usable request). */
  response: RpcResponse | null;
  /**
   * Where the answer went: sealed into the link's mailbox, written into the return URL, or nowhere, because
   * the link has no return path and the ledger (or the user) carries the result.
   */
  delivered: "mailbox" | "return" | "none";
  /** Send the user here to finish, if set. When `delivered` is "return" this URL carries the answer. */
  returnTo?: string;
  /** This link had been answered before, and what was sent is that answer again. Nobody was asked, and nothing was signed. */
  again?: true;
}

/** The part of localStorage that is used. */
export interface AnswerStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface AnswerLinkOptions {
  fetch?: typeof fetch;
  /** document.referrer, when the wallet is a page. Used to refuse a link that one site made to answer to another. */
  referrer?: string;
  signal?: AbortSignal;
  /** Unix ms. Injected for tests. */
  now?: () => number;
  /** First pause before trying again to deliver an answer; it doubles each time. Default 500 ms. */
  retryMs?: number;
  /**
   * Where this wallet remembers what it has answered, until each link expires. A link that comes back (a second scan, because the
   * first answer did not arrive) gets the same answer again, and not a second payment. Default: localStorage, or memory where there is none.
   */
  answers?: AnswerStore;
}

const REMEMBERED = "byow:answered";
const DAY = 86_400;
const memory = new Map<string, string>();
const inMemory: AnswerStore = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => void memory.set(k, v) };
function defaultStore(): AnswerStore {
  try {
    const { localStorage } = globalThis as { localStorage?: AnswerStore };
    localStorage?.getItem(REMEMBERED); // throws where a page may not keep anything
    return localStorage ?? inMemory;
  } catch {
    return inMemory;
  }
}

/** What became of a link. With no response yet, a window of this wallet has it: the user said yes there, or its answer is on the way. */
interface Answered {
  until: number;
  response?: RpcResponse;
}

/** The links this wallet has dealt with, the same for all of its windows. */
function answered(store: AnswerStore, nowS: number) {
  const read = (): Record<string, Answered> => {
    try {
      const all = JSON.parse(store.getItem(REMEMBERED) ?? "{}") as Record<string, Answered>;
      return Object.fromEntries(Object.entries(all).filter(([, a]) => a.until >= nowS));
    } catch {
      return {};
    }
  };
  return {
    get: (id: string): Answered | undefined => read()[id],
    /** null forgets it. */
    set(id: string, a: Answered | null): void {
      const { [id]: _, ...others } = read();
      const newest = Object.entries(a ? { ...others, [id]: a } : others).slice(-50);
      try {
        store.setItem(REMEMBERED, JSON.stringify(Object.fromEntries(newest)));
      } catch {
        /* full, or not allowed: the answer still goes out */
      }
    },
  };
}
const fingerprint = async (link: string): Promise<string> => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(link))), (x) => x.toString(16).padStart(2, "0")).join("");

const underway = new WeakMap<WalletCore, Map<string, Promise<LinkAnswer>>>();

/**
 * Answer one link. The request runs through the same core as every other carrier, so the same handlers, the
 * same refusals and the same review screen apply. One link gets one answer, however often it arrives and in however many windows.
 * Throws a ByowError for the user to read, when there is nobody else to tell: the link cannot be used, this wallet is busy with
 * something else, or the answer reached nobody.
 */
export async function answerLink(core: WalletCore, linkText: string, o: AnswerLinkOptions = {}): Promise<LinkAnswer> {
  const link = parseLink(linkText);
  if (link.kind !== "request") throw new ByowError("bad_request", "This link carries an answer, not a request.");

  // On the same device a browser says which page sent the user here. A page that sends users to sign for some OTHER origin is the shape of a
  // phishing link, so refuse it. No referrer (a QR, a pasted link) proves nothing, and neither does one that is not a web page (an app).
  if (o.referrer && link.returnUrl) {
    const from = URL.canParse(o.referrer) ? new URL(o.referrer) : null;
    const to = new URL(link.returnUrl).origin;
    if (from && /^https?:$/.test(from.protocol) && from.origin !== to) throw new ByowError("site_not_allowed", `This link was opened from ${from.origin} but sends the user back to ${to}.`);
  }

  // A phone can deliver one tap twice, and a person can scan again while the first is still on the screen: they share its answer.
  const id = await fingerprint(linkText.slice(linkText.indexOf("byow:")).trim());
  const mine = underway.get(core) ?? new Map<string, Promise<LinkAnswer>>();
  underway.set(core, mine);
  const first = mine.get(id);
  if (first) return { ...(await first), again: true };
  const answer = answerOnce(core, link, id, o).finally(() => mine.delete(id));
  mine.set(id, answer);
  return answer;
}

async function answerOnce(core: WalletCore, link: RequestLink, id: string, o: AnswerLinkOptions): Promise<LinkAnswer> {
  const doFetch = o.fetch ?? fetch;
  const nowS = Math.floor((o.now ?? Date.now)() / 1000);
  const until = link.expires ?? nowS + DAY;
  const done = answered(o.answers ?? defaultStore(), nowS);
  const repeat = async (before: Answered): Promise<LinkAnswer> => {
    if (!before.response) throw new ByowError("busy", "This request is being answered in another window of this wallet. If that window is gone, look whether it went through before you start again.");
    return { ...(await send(link, before.response, doFetch, o, true)), again: true };
  };
  const before = done.get(id);
  if (before) return repeat(before);

  // Only the window that has the link signs, and only it answers. It is taken when the user says yes, and at the latest before anything is sent.
  let taken = false;
  const claim = (): boolean => {
    if (!taken && !done.get(id)) {
      done.set(id, { until });
      taken = true;
    }
    return taken;
  };

  let message: unknown = link.request;
  if (link.mailbox) message = await fetchRequest(link, doFetch, o);

  const origin = deliveryOrigin(link);
  const to = deliveryOf(link);
  let response: RpcResponse | null;
  if (link.expires !== undefined && nowS > link.expires) {
    const requestId = (message as { id?: unknown } | undefined)?.id;
    response = typeof requestId === "string" ? rpcError(requestId, { code: "expired", message: "This request has expired." }) : null;
  } else {
    const out = await core.handle(message, {
      origin,
      originProof: origin ? "delivery" : "none",
      carrier: "link",
      claim,
      ...(to ? { link: to } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
      ...(link.expires === undefined ? {} : { expires: link.expires }),
    });
    // Said to the user and not to the site, which would take it for the answer.
    if (out.code === "busy" && !done.get(id)) throw new ByowError("busy", "This wallet is busy with another request. Finish that one, then open this link again.");
    response = out.response;
  }
  if (!claim()) return repeat(done.get(id)!);

  const ok = response !== null && "result" in response;
  try {
    if (!response) return { response, delivered: "none" };
    if (ok && !to && ((response as { result: unknown }).result as { submitted?: unknown } | null)?.submitted === false)
      throw new ByowError("internal", "This was signed, but the network did not take it, and the link names nobody else to send it to. Look whether it went through before you try again.");
    if (ok) done.set(id, { until, response }); // kept before it is sent, because sending is what can fail
    const sent = await send(link, response, doFetch, o);
    if (to) done.set(id, { until, response }); // the site has heard it, so a no is final too
    return sent;
  } finally {
    if (!done.get(id)?.response) done.set(id, null); // nothing came of it: the link is as good as before
  }
}

/** Get the request out of its mailbox. Throws only a ByowError, with words for the user. */
async function fetchRequest(link: RequestLink, doFetch: typeof fetch, o: AnswerLinkOptions): Promise<unknown> {
  let box: unknown;
  try {
    // No redirects: the user is told that the answer goes to this origin, so it has to be this one.
    const r = await doFetch(`${link.mailbox}/request`, { redirect: "error", ...(o.signal ? { signal: o.signal } : {}) });
    if (!r.ok) throw new ByowError("bad_request", "This request is gone. It may have expired, been withdrawn, or been answered already.");
    box = ((await r.json()) as { box?: unknown } | null)?.box;
  } catch (e) {
    if (e instanceof ByowError || o.signal?.aborted) throw e;
    throw new ByowError("internal", "The request could not be fetched: the site's mailbox cannot be reached.");
  }
  const message = await open(link.key!, "request", box);
  if (message === undefined) throw new ByowError("bad_request", "This request could not be opened with the link's key.");
  return message;
}

/** Send an answer the way the link says. */
async function send(link: RequestLink, response: RpcResponse, doFetch: typeof fetch, o: AnswerLinkOptions, again = false): Promise<LinkAnswer> {
  if (link.mailbox) {
    await deliver(doFetch, `${link.mailbox}/response`, await seal(link.key!, "response", response), o, again);
    return { response, delivered: "mailbox", ...(link.returnUrl ? { returnTo: link.returnUrl } : {}) };
  }
  if (link.returnUrl) return { response, delivered: "return", returnTo: formatAnswerLink(link.returnUrl, response, link.version) };
  return { response, delivered: "none" };
}

/**
 * Leave the answer in the mailbox. The user has already approved, and the transaction may already be on its way, so one
 * dropped connection must not lose the answer: try again for a while before giving up.
 */
async function deliver(doFetch: typeof fetch, url: string, box: string, o: AnswerLinkOptions, again: boolean): Promise<void> {
  const attempts = 5;
  let unsure = again; // an earlier attempt may have arrived without our hearing so
  for (let i = 1; ; i++) {
    let r: Response | undefined;
    try {
      r = await doFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ box }), redirect: "error", ...(o.signal ? { signal: o.signal } : {}) });
    } catch (e) {
      if (o.signal?.aborted) throw e;
      unsure = true;
    }
    if (r?.ok || (r?.status === 409 && unsure)) return;
    // The site stopped waiting (or was answered already). The user should know their approval reached nobody. A mailbox that is only busy says so.
    if (r && r.status < 500 && r.status !== 408 && r.status !== 429) throw new ByowError("expired", "The site is no longer waiting for this answer.");
    if (i === attempts) throw new ByowError("internal", "The answer could not be delivered: the site's mailbox cannot be reached.");
    await new Promise((res) => setTimeout(res, (o.retryMs ?? 500) * 2 ** (i - 1)));
  }
}

type LinkWindow = { location: { href: string; replace(url: string): void }; history?: { replaceState(data: unknown, unused: string, url?: string): void }; document?: { referrer: string } };

/**
 * For a wallet that is a web page: if this page was opened with a link in its URL, answer it and send the user
 * back. Resolves null when the URL holds no link. Call it once, at load, next to the window carrier's start().
 */
export async function answerLinkInPage(core: WalletCore, o: AnswerLinkOptions & { win?: LinkWindow } = {}): Promise<LinkAnswer | null> {
  const win = o.win ?? (window as unknown as LinkWindow);
  const href = win.location.href;
  if (!hasLink(href)) return null;
  // Take the request out of the address bar and the history before anything else: it is not for sharing or reloading.
  try {
    win.history?.replaceState(null, "", href.slice(0, href.indexOf("#")));
  } catch {
    /* some embedders forbid it */
  }
  const answer = await answerLink(core, href, { referrer: win.document?.referrer ?? "", ...o });
  if (answer.returnTo) win.location.replace(answer.returnTo);
  return answer;
}
