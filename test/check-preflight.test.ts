import http from "node:http";
import net from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { UsageError, describeFetchError, preflight, resolveTarget, urlProblem } from "../check/preflight.js";

const servers: http.Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));

/** A local server that answers by `handler`; returns its origin. */
async function serve(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as net.AddressInfo).port}`;
}
const html = (headers: Record<string, string> = {}): http.RequestListener => (_req, res) => void res.writeHead(200, { "content-type": "text/html", ...headers }).end("<title>w</title>");
const by = (p: Awaited<ReturnType<typeof preflight>>, id: string) => p.results.find((r) => r.id === id);

describe("resolveTarget", () => {
  it("opens a full URL exactly as given, query string and all", () => {
    expect(resolveTarget("http://localhost:5174/?mock=1").href).toBe("http://localhost:5174/?mock=1");
    expect(resolveTarget("  https://wallet.example/app?x=1#y ").href).toBe("https://wallet.example/app?x=1#y");
  });

  it("turns a bare domain into its front door, over http only for a local host", () => {
    expect(resolveTarget("wallet.example").href).toBe("https://wallet.example/.well-known/byow");
    expect(resolveTarget("wallet.example:8443").href).toBe("https://wallet.example:8443/.well-known/byow");
    expect(resolveTarget("localhost:5174").href).toBe("http://localhost:5174/.well-known/byow");
    expect(resolveTarget("127.0.0.1").href).toBe("http://127.0.0.1/.well-known/byow");
  });

  it("takes a host with a path as a URL whose scheme was left off, and uses it as given", () => {
    expect(resolveTarget("localhost:5174/").href).toBe("http://localhost:5174/");
    expect(resolveTarget("127.0.0.1:5174/x?y=1").href).toBe("http://127.0.0.1:5174/x?y=1");
    expect(resolveTarget("wallet.example/app?x=1").href).toBe("https://wallet.example/app?x=1");
    expect(urlProblem(resolveTarget("javascript:alert(1)"))).toEqual(expect.any(String));
  });

  it("is a usage error when it is neither", () => {
    for (const bad of ["", "https://", "not a url", "wallet.example/path with space"]) expect(() => resolveTarget(bad), bad).toThrow(UsageError);
  });
});

describe("urlProblem (SPEC 7.1)", () => {
  it("allows https, and http on localhost, 127.0.0.1 and [::1]", () => {
    for (const ok of ["https://w.example/", "http://localhost:1/", "http://127.0.0.1/", "http://[::1]:8080/"]) expect(urlProblem(new URL(ok)), ok).toBeNull();
  });

  it("refuses http elsewhere, *.localhost, other schemes and credentials", () => {
    for (const bad of ["http://w.example/", "http://app.localhost/", "ftp://w.example/", "javascript:alert(1)", "file:///etc/passwd", "https://trusted.example@evil.example/", "https://u:p@w.example/"]) {
      expect(urlProblem(new URL(bad)), bad).toEqual(expect.any(String));
    }
  });
});

describe("preflight", () => {
  it("passes a page that loads, and reports no COOP when none is sent", async () => {
    const base = await serve(html());
    const p = await preflight(new URL(base + "/"));
    expect(p.stop).toBeNull();
    expect(p.results.map((r) => `${r.id}:${r.status}`)).toEqual(["P.url:pass", "P.reachable:pass", "P.coop:pass"]);
    expect(by(p, "P.coop")?.detail).toMatch(/no Cross-Origin-Opener-Policy sent/);
  });

  it("accepts unsafe-none, and reports what it saw", async () => {
    const base = await serve(html({ "cross-origin-opener-policy": "unsafe-none" }));
    const p = await preflight(new URL(base + "/"));
    expect(by(p, "P.coop")).toMatchObject({ status: "pass", detail: "Cross-Origin-Opener-Policy: unsafe-none" });
  });

  it("stops on COOP same-origin, with exit 1's reason and without needing a browser", async () => {
    const base = await serve(html({ "cross-origin-opener-policy": "same-origin" }));
    const p = await preflight(new URL(base + "/"));
    expect(p.stop).toBe("coop");
    expect(by(p, "P.coop")).toMatchObject({ status: "fail", doc: expect.stringContaining("#76-headers") });
    // Parameters on the header do not hide it.
    const base2 = await serve(html({ "cross-origin-opener-policy": 'Same-Origin; report-to="x"' }));
    expect((await preflight(new URL(base2 + "/"))).stop).toBe("coop");
  });

  it("looks at every hop: a redirect that sends same-origin severs the opener too (SPEC 7.6)", async () => {
    const base = await serve((req, res) => {
      if (req.url === "/.well-known/byow") return void res.writeHead(307, { location: "/wallet/", "cross-origin-opener-policy": "same-origin" }).end();
      html()(req, res);
    });
    const p = await preflight(new URL(base + "/.well-known/byow"));
    expect(p.stop).toBe("coop");
    expect(p.hops.map((h) => h.status)).toEqual([307, 200]);
    expect(by(p, "P.coop")?.detail).toMatch(/redirect on the way/);
  });

  it("follows redirects on the same origin and says so", async () => {
    const base = await serve((req, res) => (req.url === "/" ? void res.writeHead(302, { location: "/connect/" }).end() : html()(req, res)));
    const p = await preflight(new URL(base + "/"));
    expect(p.stop).toBeNull();
    expect(by(p, "P.reachable")).toMatchObject({ status: "pass", detail: expect.stringContaining("after 1 redirect to /connect/") });
  });

  it("stops on every COOP value that cuts a wallet off, the one that sounds harmless included", async () => {
    for (const coop of ["same-origin-allow-popups", "noopener-allow-popups"]) {
      const p = await preflight(new URL((await serve(html({ "cross-origin-opener-policy": coop }))) + "/"));
      expect(p.stop, coop).toBe("coop");
      expect(by(p, "P.coop"), coop).toMatchObject({ status: "fail", detail: expect.stringContaining(coop) });
    }
    expect((await preflight(new URL((await serve(html({ "cross-origin-opener-policy": "unsafe-none" }))) + "/"))).stop).toBeNull();
  });

  it("warns about a redirect to another origin and a non-page, and still runs", async () => {
    const other = await serve(html());
    const away = await serve((_req, res) => void res.writeHead(302, { location: other + "/" }).end());
    expect(by(await preflight(new URL(away + "/")), "P.reachable")).toMatchObject({ status: "warn", detail: expect.stringMatching(/another origin/) });

    const json = await serve((_req, res) => void res.writeHead(200, { "content-type": "application/json" }).end("{}"));
    expect(by(await preflight(new URL(json + "/")), "P.reachable")).toMatchObject({ status: "warn", detail: expect.stringMatching(/not a web page/) });
  });

  it("fails an error status, naming the front door when that is what was asked for", async () => {
    const base = await serve((_req, res) => void res.writeHead(404).end("no"));
    const p = await preflight(new URL(base + "/.well-known/byow"));
    expect(p.stop).toBe("unreachable");
    expect(by(p, "P.reachable")).toMatchObject({ status: "fail", detail: expect.stringMatching(/answers 404.*full URL/) });
    expect(by(await preflight(new URL(base + "/wallet")), "P.reachable")?.detail).not.toMatch(/full URL/);
  });

  it("refuses a URL a site would refuse, before any request", async () => {
    let hit = false;
    const base = await serve((_req, res) => ((hit = true), void res.end()));
    const p = await preflight(new URL(base.replace("127.0.0.1", "u:p@127.0.0.1") + "/"));
    expect(p.stop).toBe("refused");
    expect(by(p, "P.url")?.status).toBe("fail");
    expect(hit).toBe(false);
    expect((await preflight(new URL("http://wallet.example/"))).stop).toBe("refused");
  });

  it("refuses a redirect to somewhere a site would refuse", async () => {
    const base = await serve((_req, res) => void res.writeHead(302, { location: "http://wallet.example/" }).end());
    const p = await preflight(new URL(base + "/"));
    expect(p.stop).toBe("refused");
    expect(by(p, "P.reachable")?.detail).toMatch(/redirects to http:\/\/wallet.example/);
  });

  it("fails fast on a port nobody listens on", async () => {
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const port = (s.address() as net.AddressInfo).port;
    await new Promise((r) => s.close(r));
    const t0 = Date.now();
    const p = await preflight(new URL(`http://127.0.0.1:${port}/`));
    expect(p.stop).toBe("unreachable");
    expect(by(p, "P.reachable")?.detail).toMatch(/connection refused/);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("gives up on a server that never answers, and on a redirect loop", async () => {
    const stuck = await serve(() => {});
    const t0 = Date.now();
    const p = await preflight(new URL(stuck + "/"), { timeoutMs: 300 });
    expect(p.stop).toBe("unreachable");
    expect(by(p, "P.reachable")?.detail).toMatch(/no answer within/);
    expect(Date.now() - t0).toBeLessThan(3000);

    const loop = await serve((_req, res) => void res.writeHead(302, { location: "/" }).end());
    const q = await preflight(new URL(loop + "/"), { maxHops: 3 });
    expect(q.stop).toBe("unreachable");
    expect(by(q, "P.reachable")?.detail).toMatch(/more than 3 redirects/);
  });
});

describe("describeFetchError", () => {
  it("turns what undici throws into a sentence", () => {
    const e = (code: string, message = "") => Object.assign(new TypeError("fetch failed"), { cause: { code, message } });
    expect(describeFetchError(e("ENOTFOUND"), 8000)).toMatch(/no such host/);
    expect(describeFetchError(e("ECONNREFUSED"), 8000)).toMatch(/nothing is listening/);
    expect(describeFetchError(e("DEPTH_ZERO_SELF_SIGNED_CERT"), 8000)).toMatch(/TLS certificate/);
    expect(describeFetchError(Object.assign(new Error("x"), { name: "TimeoutError" }), 8000)).toBe("no answer within 8 seconds");
    expect(describeFetchError(new Error("boom"), 8000)).toBe("boom");
  });
});
