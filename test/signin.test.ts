// Sign-in text (CAIP-122, which is ERC-4361 on EVM chains): the exact bytes, what a verifier accepts, and what a wallet refuses
// to sign for a site that is not the one it names.
import { describe, expect, it } from "vitest";
import { TEXT_CHALLENGE_RE, assertOwnSignIn, checkAge, checkSignInText, newChallenge, ownOrigins, signInText, type SignInFields } from "../src/signin.js";

const ISSUED = "2026-12-16T10:00:00.000Z";
const NOW = Date.parse(ISSUED) + 5000;
const fields: SignInFields = { origin: "https://site.example", blockchain: "Ethereum", address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", reference: "1440000", challenge: "32891756abcdef01", issuedAt: ISSUED };
const want = (over: object = {}) => ({ origin: fields.origin, blockchain: "Ethereum", address: fields.address, reference: "1440000", challenge: fields.challenge, now: NOW, ...over });

describe("signInText", () => {
  it("is exactly this", () => {
    expect(signInText(fields)).toBe(
      "site.example wants you to sign in with your Ethereum account:\n0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2\n\n\nURI: https://site.example\nVersion: 1\nChain ID: 1440000\nNonce: 32891756abcdef01\nIssued At: 2026-12-16T10:00:00.000Z",
    );
  });

  it("leaves the scheme out for https only, because a bare host means https", () => {
    expect(signInText({ ...fields, origin: "https://site.example:8443" })).toMatch(/^site\.example:8443 wants/);
    expect(signInText({ ...fields, origin: "http://localhost:5173" })).toMatch(/^http:\/\/localhost:5173 wants/);
  });
});

describe("checkSignInText", () => {
  it("accepts the text for this site, address, chain and nonce, and returns when it was signed", () => {
    expect(checkSignInText(signInText(fields), want())).toEqual({ ok: true, iat: Math.floor(Date.parse(ISSUED) / 1000) });
    expect(checkSignInText(signInText({ ...fields, issuedAt: "2026-12-16T10:00:00Z" }), want()).ok).toBe(true); // no milliseconds
    expect(checkSignInText(signInText(fields), want({ origin: ["https://www.site.example", "https://site.example/"] })).ok).toBe(true);
  });

  it("says which part is for something else", () => {
    const cases: [object, RegExp][] = [
      [{ origin: "https://evil.example" }, /origin/],
      [{ origin: "http://site.example" }, /origin/],
      [{ origin: "https://site.example:8443" }, /origin/],
      [{ address: "0x0000000000000000000000000000000000000001" }, /address/],
      [{ reference: "1" }, /chain/],
      [{ challenge: "anothernonce" }, /challenge/],
      [{ blockchain: "Stellar" }, /not the sign-in text/], // the same site, and another kind of account
    ];
    for (const [over, reason] of cases) expect(checkSignInText(signInText(fields), want(over)), JSON.stringify(over)).toMatchObject({ ok: false, reason: expect.stringMatching(reason) });
  });

  it("names both sites when they differ, and says so when the server is configured with something that is not an origin", () => {
    expect(checkSignInText(signInText(fields), want({ origin: ["https://a.example", "https://b.example"] }))).toEqual({ ok: false, reason: `signed for another origin: ${fields.origin}, and this site is https://a.example or https://b.example` });
    for (const bad of ["your.site", "your.site:443", "localhost:5173", "", "https://"]) expect(() => checkSignInText(signInText(fields), want({ origin: bad })), bad).toThrow(/written in full/);
    expect(() => checkSignInText(signInText(fields), want({ origin: "app://wallet" }))).not.toThrow();
  });

  it("refuses anything added, removed or moved: there is one text and no parser to fool", () => {
    const text = signInText(fields);
    const lines = text.split("\n");
    const edits = [
      text + "\n",
      " " + text,
      text.replace("Version: 1", "Version: 2"),
      text.replace("\n\n\n", "\n\nI also agree to pay 100 XRP.\n\n"),
      text.replace("\n\n\n", "\n\n"),
      text + "\nResources:\n- https://evil.example",
      text.replace("\nIssued At", "\nExpiration Time: 2030-01-01T00:00:00Z\nIssued At"),
      text.replace("Nonce: ", "nonce: "),
      text.replaceAll("\n", "\r\n"),
      [...lines.slice(0, 5), lines[6], lines[5], ...lines.slice(7)].join("\n"),
      text.replace("site.example wants", "site.example​ wants"),
      "",
      "Issued At: " + ISSUED,
    ];
    for (const t of edits) expect(checkSignInText(t, want()).ok, JSON.stringify(t)).toBe(false);
    for (const t of [null, undefined, 5, {}, [text], "x".repeat(5000)]) expect(checkSignInText(t, want()).ok).toBe(false);
  });

  it("refuses a proof that is old, from the future, or carries no real time", () => {
    expect(checkSignInText(signInText(fields), want({ now: NOW + 600_000 })).ok).toBe(false);
    expect(checkSignInText(signInText(fields), want({ now: NOW + 600_000, maxAgeSeconds: 3600 })).ok).toBe(true);
    expect(checkSignInText(signInText(fields), want({ now: NOW - 3600_000 }))).toMatchObject({ reason: "signed in the future" });
    for (const issuedAt of ["", "now", "2026-13-40T99:99:99Z", "2026-12-16T10:00:00+00:00", "2026-12-16", "1734343200"]) {
      expect(checkSignInText(signInText({ ...fields, issuedAt }), want()).ok, issuedAt).toBe(false);
    }
  });

  it("SECURITY: with no nonce of its own the verifier refuses, instead of matching a proof that has none either", () => {
    for (const challenge of [undefined, "", "short", "has-dash-in-it", null]) {
      expect(checkSignInText(signInText({ ...fields, challenge: challenge as never }), want({ challenge })), String(challenge)).toMatchObject({ ok: false, reason: expect.stringContaining("no valid challenge") });
    }
  });

  it("a limit that is not a number refuses rather than accepts", () => {
    expect(checkAge(1000, { now: 1_000_000, maxAgeSeconds: NaN })).not.toBeNull();
    expect(checkAge(1000, { now: 1_000_000 })).toBeNull();
  });
});

describe("newChallenge", () => {
  it("is 128 bits, never repeats, and fits every chain's rule", () => {
    const all = new Set(Array.from({ length: 500 }, newChallenge));
    expect(all.size).toBe(500);
    for (const c of all) expect(c).toMatch(/^[0-9a-f]{32}$/);
    expect(TEXT_CHALLENGE_RE.test(newChallenge())).toBe(true);
  });
});

describe("ownOrigins", () => {
  it("normalises web origins, keeps an app's own scheme, and throws on what is not one", () => {
    expect(ownOrigins("https://Site.Example:443/path?x")).toEqual(["https://site.example"]);
    expect(ownOrigins(["capacitor://localhost"])).toEqual(["capacitor://localhost"]);
    expect(() => ownOrigins("site.example")).toThrow();
  });
});

describe("assertOwnSignIn: what a wallet refuses to sign as a message", () => {
  const ok = (text: string, origin: string | null) => expect(() => assertOwnSignIn(text, origin), `${origin}: ${text.slice(0, 60)}`).not.toThrow();
  const no = (text: string, origin: string | null) => expect(() => assertOwnSignIn(text, origin), `${origin}: ${text.slice(0, 60)}`).toThrow(expect.objectContaining({ code: "bad_params" }));
  const text = signInText(fields);

  it("lets through any message that is not a sign-in, whoever asks", () => {
    for (const t of ["hello", "", "I want to sign in later", "gm ".repeat(100)]) (ok(t, "https://evil.example"), ok(t, null));
  });

  it("lets a site ask for a sign-in to itself: that is how existing Sign-In with Ethereum sites work", () => {
    ok(text, "https://site.example");
    ok(text.replace("site.example wants", "https://site.example wants"), "https://site.example");
    ok(text.replace("\n\n\n", "\n\nI accept the terms: https://site.example/tos\n\n"), "https://site.example");
    ok("localhost:3000 wants you to sign in with your Ethereum account:\n0x", "http://localhost:3000"); // what every development site writes
  });

  it("refuses a sign-in to anywhere else, including the same host on another scheme or port", () => {
    for (const origin of ["https://evil.example", "http://site.example", "https://site.example:8443", "https://www.site.example", "https://site.example.evil.example", null]) no(text, origin);
    no("localhost:3000 wants you to sign in with your Ethereum account:\n0x", "http://localhost:4000");
  });

  it("refuses text that uses the words of a sign-in without being one", () => {
    for (const t of [
      "\n" + text,
      " " + text,
      "please read: " + text,
      text.replace("account:\n", "account: "),
      text.replace("wants you to sign in", "Wants You To Sign In"),
      text.replace("wants you to sign", "wants  you to sign"),
      "site.example@evil.example wants you to sign in with your Ethereum account:\n0x",
      "site.example/path wants you to sign in with your Ethereum account:\n0x",
      " wants you to sign in with your Ethereum account:\n0x",
    ]) no(t, "https://site.example");
  });
});
