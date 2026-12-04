// byow-check's front door, driven in-process with a fake terminal. Nothing here starts a browser: every case
// ends at argument parsing or at preflight, which is the point of both.
import http from "node:http";
import net from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { EXIT } from "../check/args.js";
import { main, type IO } from "../check/run.js";
import { VERSION } from "../check/version.js";

function fakeIO(over: Partial<IO> = {}): IO & { stdout: string; stderr: string } {
  const io = {
    stdout: "",
    stderr: "",
    out(t: string) {
      io.stdout += t;
    },
    err(t: string) {
      io.stderr += t;
    },
    env: {},
    stdoutIsTTY: false,
    stderrIsTTY: false,
    stdinIsTTY: false,
    columns: 100,
    waitForEnter: async () => {},
    headless: true,
    ...over,
  };
  return io;
}

const servers: http.Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));
async function serve(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as net.AddressInfo).port}/`;
}

describe("byow-check main()", () => {
  it("--help prints the usage and exits 0; --version prints the version and exits 0", async () => {
    const a = fakeIO();
    expect(await main(["--help"], a)).toBe(EXIT.ok);
    expect(a.stdout).toMatch(/^byow-check .*: does this wallet speak BYOW\?/);
    expect(a.stdout).toContain("Exit codes");
    expect(a.stderr).toBe("");
    const b = fakeIO();
    expect(await main(["--version"], b)).toBe(EXIT.ok);
    expect(b.stdout).toBe(`${VERSION}\n`);
  });

  it("a usage error goes to stderr with exit 2, and says what to do", async () => {
    for (const argv of [[], ["--bogus"], ["a", "b"], ["w", "--browser", "ie"], ["not a url at all/"]]) {
      const io = fakeIO();
      expect(await main(argv, io), argv.join(" ")).toBe(EXIT.usage);
      expect(io.stdout).toBe("");
      expect(io.stderr).toMatch(/^byow-check: /);
    }
  });

  it("--manual needs a person: with no terminal on stdin it is a usage error", async () => {
    const io = fakeIO({ stdinIsTTY: false });
    expect(await main(["https://wallet.example/", "--manual"], io)).toBe(EXIT.usage);
    expect(io.stderr).toMatch(/needs a person at a terminal/);
  });

  it("a URL a site would refuse exits 3 without touching the network", async () => {
    const io = fakeIO();
    expect(await main(["http://wallet.example/"], io)).toBe(EXIT.refused);
    expect(io.stdout).toMatch(/✗ P\.url/);
    expect(io.stdout).toMatch(/Nothing was run in a browser\./);
  });

  it("an unreachable wallet exits 3 within a moment, with one clear failure and no browser", async () => {
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const port = (s.address() as net.AddressInfo).port;
    await new Promise((r) => s.close(r));
    const io = fakeIO();
    const t0 = Date.now();
    expect(await main([`http://127.0.0.1:${port}/`], io)).toBe(EXIT.refused);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(io.stdout.match(/✗ [PL]\d?\./g)).toHaveLength(1);
    expect(io.stdout).toMatch(/connection refused/);
    expect(io.stdout).not.toMatch(/L0\./);
  });

  it("a wallet page that sends COOP: same-origin fails with exit 1 and no browser, naming the rule", async () => {
    const url = await serve((_req, res) => void res.writeHead(200, { "content-type": "text/html", "cross-origin-opener-policy": "same-origin" }).end("<title>w</title>"));
    const io = fakeIO();
    expect(await main([url], io)).toBe(EXIT.failed);
    expect(io.stdout).toMatch(/✗ P\.coop/);
    expect(io.stdout).toMatch(/SPEC\.md#76-headers/);
  });

  it("--format json writes one JSON document to stdout, and nothing else", async () => {
    const io = fakeIO();
    expect(await main(["http://wallet.example/", "--format", "json"], io)).toBe(EXIT.refused);
    const report = JSON.parse(io.stdout);
    expect(report).toMatchObject({ tool: "byow-check", version: VERSION, spec: "0.2", url: "http://wallet.example/", exitCode: EXIT.refused, runs: [] });
    expect(report.preflight).toMatchObject({ ok: false });
    expect(report.preflight.results[0]).toMatchObject({ id: "P.url", status: "fail" });
    expect(report.summary).toEqual({ passed: 0, failed: 1, warned: 0, skipped: 0 });
    expect(io.stderr).toBe("");
  });

  it("colours only on a terminal, and never against NO_COLOR", async () => {
    const tty = fakeIO({ stdoutIsTTY: true });
    await main(["http://wallet.example/"], tty);
    expect(tty.stdout).toContain("\x1b[");
    const quiet = fakeIO({ stdoutIsTTY: true, env: { NO_COLOR: "1" } });
    await main(["http://wallet.example/"], quiet);
    expect(quiet.stdout).not.toContain("\x1b");
    const piped = fakeIO();
    await main(["http://wallet.example/"], piped);
    expect(piped.stdout).not.toContain("\x1b");
  });
});
