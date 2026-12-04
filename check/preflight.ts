// Before a browser is started: is this a URL a site may open, does it load, and does it cut window.opener?
// Three answers up front replace what used to be fifteen seconds of "never said ready" for every check.
//
// The URL rules are SPEC 7.1 and the front door is SPEC 10. They are written out here, and not imported from the
// site SDK, because the checker must not share code with the thing it judges (see CLAUDE.md).

import { VERSION } from "./version.js";
import { result, type Result } from "./rules.js";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const FRONT_DOOR = "/.well-known/byow";
// A bare host with an optional port: what a person types when they mean "the wallet at this domain".
const BARE_HOST_RE = /^(?:\[[0-9a-fA-F:]+\]|[^\s/?#@\\:[\]]+)(?::\d{1,5})?$/u;

export class UsageError extends Error {}

/** What to open for what the person typed. A bare domain means its front door; anything else is used exactly as given. */
export function resolveTarget(input: string): URL {
  const text = input.trim();
  let candidate = text;
  if (!text.includes("://")) {
    const scheme = (host: string) => (LOCAL_HOSTS.has(host.replace(/:\d{1,5}$/, "")) ? "http" : "https");
    const withPath = /^((?:\[[0-9a-fA-F:]+\]|[^\s/?#@\\:[\]]+)(?::\d{1,5})?)([/?#]\S*)$/u.exec(text);
    if (BARE_HOST_RE.test(text)) candidate = `${scheme(text)}://${text}${FRONT_DOOR}`;
    // A host with a path is a URL somebody left the scheme off: used as given, like any full URL.
    else if (withPath) candidate = `${scheme(withPath[1]!)}://${text}`;
  }
  try {
    return new URL(candidate);
  } catch {
    throw new UsageError(`"${input}" is not a URL or a domain`);
  }
}

/** SPEC 7.1, as a sentence about what is wrong, or null when nothing is. */
export function urlProblem(u: URL): string | null {
  const local = LOCAL_HOSTS.has(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    return u.protocol === "http:" ? `${u.origin} is http: a wallet must be https (http is allowed only for localhost, 127.0.0.1 and [::1])` : `${u.protocol} URLs are not wallets: use https`;
  }
  if (u.username || u.password) return "the URL has a username or password, which sites refuse: https://trusted.example@evil.example/ really is evil.example";
  return null;
}

export interface Hop {
  url: string;
  status: number;
  /** The Cross-Origin-Opener-Policy this response sent, or null. */
  coop: string | null;
}

export interface Preflight {
  /** What the browser will be told to open. */
  target: URL;
  results: Result[];
  hops: Hop[];
  /** Why nothing can run, if so. "refused" and "unreachable" are exit 3, "coop" is exit 1. */
  stop: "refused" | "unreachable" | "coop" | null;
  ms: number;
}

type Fetch = typeof fetch;

/** The reason a request failed, in words a person can act on. */
export function describeFetchError(e: unknown, timeoutMs: number): string {
  const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = err?.cause?.code ?? "";
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return `no answer within ${Math.round(timeoutMs / 1000)} seconds`;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "no such host (DNS found nothing)";
  if (code === "ECONNREFUSED") return "connection refused: nothing is listening there";
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") return "the connection was reset";
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return "the connection timed out";
  if (/CERT|SSL|TLS|SELF_SIGNED|ALTNAME/i.test(code) || /certificate/i.test(err?.cause?.message ?? "")) return `TLS certificate problem (${code || err?.cause?.message}). A browser would refuse it too`;
  return err?.cause?.message ?? err?.message ?? "the request failed";
}

const coopToken = (h: string | null): string | null => (h === null ? null : (h.split(";")[0] ?? "").trim().toLowerCase() || null);

export async function preflight(target: URL, opts: { fetch?: Fetch; timeoutMs?: number; maxHops?: number } = {}): Promise<Preflight> {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const maxHops = opts.maxHops ?? 6;
  const t0 = Date.now();
  const out: Preflight = { target, results: [], hops: [], stop: null, ms: 0 };
  const done = (): Preflight => ((out.ms = Date.now() - t0), out);

  // P.url
  const problem = urlProblem(target);
  if (problem) {
    out.results.push(result("P.url", "fail", problem));
    out.stop = "refused";
    return done();
  }
  out.results.push(result("P.url", "pass", target.protocol === "https:" ? "https, no credentials" : "http on a local host, no credentials"));

  // P.reachable: follow redirects by hand so that every hop's headers are seen (a redirect can carry COOP too).
  let url = target;
  let final: Response | null = null;
  try {
    for (let hop = 0; ; hop++) {
      const res = await doFetch(url, {
        redirect: "manual",
        headers: { "user-agent": `byow-check/${VERSION}`, accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      void res.body?.cancel().catch(() => {});
      out.hops.push({ url: url.href, status: res.status, coop: res.headers.get("cross-origin-opener-policy") });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (location === null) {
        final = res;
        break;
      }
      if (hop + 1 >= maxHops) throw Object.assign(new Error(`more than ${maxHops} redirects`), { cause: { message: `more than ${maxHops} redirects` } });
      url = new URL(location, url);
      const next = urlProblem(url);
      if (next) {
        out.results.push(result("P.reachable", "fail", `redirects to ${url.origin}, which a site would refuse: ${next}`));
        out.stop = "refused";
        return done();
      }
    }
  } catch (e) {
    out.results.push(result("P.reachable", "fail", describeFetchError(e, timeoutMs)));
    out.stop = "unreachable";
    return done();
  }

  const last = out.hops[out.hops.length - 1]!;
  const via = out.hops.length > 1 ? `, after ${out.hops.length - 1} redirect${out.hops.length > 2 ? "s" : ""} to ${new URL(last.url).pathname}` : "";
  if (last.status >= 400) {
    out.results.push(result("P.reachable", "fail", `${last.url} answers ${last.status}${via}${target.pathname === FRONT_DOOR ? `. A bare domain means ${FRONT_DOOR}: give the wallet's full URL if it lives elsewhere` : ""}`));
    out.stop = "unreachable";
    return done();
  }
  const type = final!.headers.get("content-type") ?? "";
  const isPage = /html/i.test(type);
  const crosses = new URL(last.url).origin !== target.origin;
  out.results.push(
    result(
      "P.reachable",
      isPage && !crosses ? "pass" : "warn",
      `${last.status} in ${Date.now() - t0} ms${via}` +
        (isPage ? "" : `. It serves ${type || "no content type"}, not a web page: a wallet window is a page`) +
        (crosses ? `. It ends on ${new URL(last.url).origin}, another origin: sites refuse a wallet that redirects away (SPEC 7.4)` : ""),
    ),
  );

  // P.coop: any hop. SPEC 7.6 forbids "same-origin"; "same-origin-allow-popups" is not forbidden there and is not measured.
  const sent = out.hops.map((h) => ({ ...h, token: coopToken(h.coop) })).filter((h) => h.token !== null);
  const severs = sent.find((h) => h.token === "same-origin");
  const softer = sent.find((h) => h.token === "same-origin-allow-popups" || h.token === "noopener-allow-popups");
  if (severs) {
    out.results.push(result("P.coop", "fail", `Cross-Origin-Opener-Policy: ${severs.coop} on ${severs.url}${severs.url === last.url ? "" : " (a redirect on the way)"}`));
    out.stop = "coop";
  } else if (softer) {
    out.results.push(result("P.coop", "warn", `Cross-Origin-Opener-Policy: ${softer.coop}. SPEC 7.6 forbids only same-origin, and this value is unmeasured: if byow_ready never arrives, send unsafe-none`));
  } else {
    out.results.push(result("P.coop", "pass", sent.length ? `Cross-Origin-Opener-Policy: ${sent[sent.length - 1]!.coop}` : "no Cross-Origin-Opener-Policy sent"));
  }
  return done();
}
