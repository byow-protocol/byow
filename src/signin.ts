// Sign-in text: what a wallet signs to prove it controls an account, on every chain whose wallets sign text.
// The format is CAIP-122, which on EVM chains is ERC-4361 (Sign-In with Ethereum) word for word, so a server that
// already checks Sign-In with Ethereum can check a BYOW sign-in with the code it has. Zero dependencies.
//
// One rule makes it safe, the same as for every BYOW proof: the WALLET writes the origin. A site supplies only its
// nonce, so a proof cannot be collected by one site for use at another.
//
// There is no parser here to disagree with another parser. The verifier knows every field but the time, so it
// writes the text it expects and compares.

import { ByowError, safeText } from "./protocol.js";

/** A site's nonce. Letters and digits only: ERC-4361 allows nothing else. `newChallenge()` makes one. */
export const TEXT_CHALLENGE_RE = /^[A-Za-z0-9]{8,128}$/;

/** A fresh nonce (128 random bits) that is valid on every chain. Make it on your server, keep it, and use it once. */
export function newChallenge(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, "0")).join("");
}

export interface SignInFields {
  /** The origin the WALLET saw asking, e.g. https://site.example. */
  origin: string;
  /** What people call the accounts: "Ethereum", "Stellar", "Bitcoin". */
  blockchain: string;
  address: string;
  /** The CAIP-2 reference: the part of the chain id after the colon. */
  reference: string;
  challenge: string;
  /** RFC 3339, in UTC. */
  issuedAt: string;
  /** Where the answer goes, when the request came by link and not from a page that the browser vouched for. */
  link?: string;
}

/** Who is asking, as the first line says it: a bare host means https, so any other scheme is written out. */
function domainOf(origin: string): string {
  return origin.startsWith("https://") ? origin.slice("https://".length) : origin;
}

/** The text to sign. Every byte is fixed by the fields. */
export function signInText(f: SignInFields): string {
  return [
    `${domainOf(f.origin)} wants you to sign in with your ${f.blockchain} account:`,
    f.address,
    "",
    "",
    `URI: ${f.link ?? f.origin}`,
    "Version: 1",
    `Chain ID: ${f.reference}`,
    `Nonce: ${f.challenge}`,
    `Issued At: ${f.issuedAt}`,
  ].join("\n");
}

export type TextCheck = { ok: true; /** Unix seconds. */ iat: number; /** Where the answer went, when the sign-in came by link. */ link?: string } | { ok: false; reason: string };

const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** "https://site.example/" and "https://site.example" are the same origin. A list is every origin this site serves. */
export function ownOrigins(origin: string | readonly string[]): string[] {
  return (typeof origin === "string" ? [origin] : [...origin]).map((o) => {
    // A site that configured something else should hear about it, and not that every proof is wrong.
    if (!/^[a-z][a-z0-9+.-]*:\/\/[^\s]/i.test(o) || !URL.canParse(o)) throw new TypeError(`origin has to be written in full, like https://your.site (got "${o}")`);
    const u = new URL(o);
    return u.origin === "null" ? o : u.origin; // an app's own scheme has no URL.origin
  });
}

/** Why a proof for another site is refused, with both names in it: half the time it is the server that is configured for another site. */
export const wrongOrigin = (signed: unknown, want: string | readonly string[]): string => `signed for another origin: ${safeText(String(signed), 100) || "none"}, and this site is ${ownOrigins(want).join(" or ")}`;

/** Why another key's proof is refused, in every family. */
export const NOT_OWN_KEY = "signed by a key that is not this account's own, and nobody has asked the chain whether it may act for this account";

/** The origin a checking profile expects: what it was given, or the page's own. */
export function expectedOrigin(origin: string | readonly string[] | undefined): string | readonly string[] {
  if (origin !== undefined) return origin;
  if (typeof location === "undefined") throw new TypeError("pass { origin }: the origin you serve. There is no page here to take it from.");
  return location.origin;
}

/** What every checking profile can be told about sign-ins. */
export interface SignInOptions {
  /** The origin(s) a proof must name. Default: this page's. A server has to say. */
  origin?: string | readonly string[];
  /**
   * Where your own links send their answers: your return page's URL, your mailbox's URL. A sign-in that came by any other link is refused,
   * and with no list every one is, because anybody can make a link (SPEC 8.6). In the page the SDK knows which link it made.
   */
  links?: readonly string[];
  /** How old a proof may be. Default 600 seconds. */
  maxAgeSeconds?: number;
}

/** The same for one answer. `via.link` is where the page's own link sent it, when there was one. */
export function expectation(o: SignInOptions, params: Record<string, unknown>, via?: { link?: string }) {
  return {
    origin: expectedOrigin(o.origin),
    links: o.links ?? (via?.link ? [via.link] : []),
    chain: String(params.chain),
    challenge: String(params.challenge),
    ...(o.maxAgeSeconds === undefined ? {} : { maxAgeSeconds: o.maxAgeSeconds }),
  };
}

/** Is this when the proof should have been made? Shared by every family's check. `iat` and the limits are in seconds. */
export function checkAge(iat: number, o: { now?: number; maxAgeSeconds?: number }): string | null {
  const nowS = Math.floor((o.now ?? Date.now()) / 1000);
  if (iat > nowS + 120) return "signed in the future";
  if (!(nowS - iat <= (o.maxAgeSeconds ?? 600))) return "proof is too old";
  return null;
}

/**
 * Who this sign-in was made for: one of the site's own origins, as the browser showed it to the wallet; or, by link, an address the site has
 * listed, at that address's own origin. By default none is. Anybody can make a link that sends its answer to a site (to its mailbox, or
 * through a page of it that redirects) and read it there, and such a sign-in has to look different from one made on the site.
 */
export function signedFor(at: unknown, want: { origin: string | readonly string[]; links?: readonly string[] }): { origin: string; link?: string } | { reason: string } {
  const own = ownOrigins(want.origin);
  if (typeof at !== "string") return { reason: wrongOrigin(at, want.origin) };
  if (own.includes(at)) return { origin: at };
  const link = (want.links ?? []).map((l) => new URL(l).href).find((l) => l === at);
  if (link) return { origin: new URL(link).origin, link };
  const byLink = URL.canParse(at) && new URL(at).href === at && own.includes(new URL(at).origin);
  return { reason: byLink ? `signed over a link that sends its answer to ${safeText(at, 100)}, where this site has not said that it takes sign-ins (links)` : wrongOrigin(at, want.origin) };
}

export interface TextExpectation extends Omit<SignInFields, "origin" | "issuedAt" | "link"> {
  origin: string | readonly string[];
  /** Where this site's own links send their answers: its return page's URL, its mailbox's URL. Absent: it takes no sign-ins by link. */
  links?: readonly string[];
  /** Unix ms. Default Date.now(). */
  now?: number;
  /** Default 600 seconds. */
  maxAgeSeconds?: number;
}

/** Is this exactly the text a wallet should have signed for this site, address, chain and nonce, recently? */
export function checkSignInText(text: unknown, want: TextExpectation): TextCheck {
  const no = (reason: string): TextCheck => ({ ok: false, reason });
  // A server whose nonce has gone missing must not end up comparing nothing with nothing.
  if (typeof want.challenge !== "string" || !TEXT_CHALLENGE_RE.test(want.challenge)) return no("there is no valid challenge to check it against");
  if (typeof text !== "string" || text.length > 4096) return no("no sign-in text");
  const issuedAt = /\nIssued At: (\S+)$/.exec(text)?.[1] ?? "";
  const ms = UTC_TIME.test(issuedAt) ? Date.parse(issuedAt) : NaN;
  if (!Number.isFinite(ms)) return no("the sign-in text has no usable time");
  const who = signedFor(/^URI: (.*)$/.exec(text.split("\n")[4] ?? "")?.[1], want);
  if ("reason" in who) return no(who.reason);
  const expected = signInText({ ...who, blockchain: want.blockchain, address: want.address, reference: want.reference, challenge: want.challenge, issuedAt });
  if (text !== expected) return no(difference(text, expected));
  const iat = Math.floor(ms / 1000);
  const age = checkAge(iat, want);
  return age ? no(age) : { ok: true, iat, ...(who.link ? { link: who.link } : {}) };
}

/** Which line is wrong, for whoever reads the log. */
function difference(text: string, expected: string): string {
  const got = text.split("\n");
  const want = expected.split("\n");
  const at = want.findIndex((line, i) => got[i] !== line);
  switch (at) {
    case 1:
      return "the sign-in text names a different address";
    case 6:
      return "signed for a different chain";
    case 7:
      return "signed for a different challenge";
    default:
      return "not the sign-in text this protocol defines";
  }
}

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/**
 * The origin that a host written without a scheme means, to the site that is asking: https. Only on localhost, where development runs on
 * http, does it mean whatever the page that asks is on. null when it is not a host.
 */
export function hostOrigin(host: string, asking: string): string | null {
  if (!/^[^\s/?#@\\]+$/.test(host)) return null;
  try {
    return ownOrigins(`${LOCAL.test(host) ? asking.slice(0, asking.indexOf(":")) : "https"}://${host}`)[0]!;
  } catch {
    return null;
  }
}

/**
 * For a wallet, before it shows a message a site asked it to sign: if the message is a sign-in, it must be a sign-in
 * to the site that is asking. Otherwise one site could have a user sign their way into another. Text that uses the
 * words of a sign-in without being a well-formed one is refused too, and so is one that came by link and does not say so
 * (`link`: where the answer goes). Anything else passes. Throws bad_params.
 */
export function assertOwnSignIn(text: string, origin: string | null, link?: string): void {
  if (!/wants\s+you\s+to\s+sign\s+in\s+with\s+your/i.test(text)) return;
  const m = /^(?:([a-zA-Z][a-zA-Z0-9+.-]*):\/\/)?([^\s/?#@]+) wants you to sign in with your [^\n]+ account:\n/.exec(text);
  let claimed: string | null = null;
  if (m && origin !== null) {
    try {
      claimed = m[1] ? ownOrigins(`${m[1]}://${m[2]}`)[0]! : hostOrigin(m[2]!, origin);
    } catch {
      /* not a host */
    }
  }
  if (claimed === null || claimed !== origin) throw new ByowError("bad_params", "This message signs you in somewhere else than the site that is asking, or is not a valid sign-in message.");
  if (link !== undefined && !text.includes(`\nURI: ${link}\n`)) throw new ByowError("bad_params", "A sign-in asked for by link has to say where its answer goes. Ask for it with the connect method.");
}
