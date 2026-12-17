// byow-check must be able to FAIL. These tests run it against a good wallet on every engine and against
// a deliberately naive one, and pin exactly which checks the naive wallet is caught on. They also pin what the
// checker does when there is nothing to test, and that a person at the keyboard can stand in for the buttons.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main, type IO } from "../../check/run.js";
import { buildCheck, buildExamples, bundlePage, freePort, killServers, listen, root, spawnServer, staticPage } from "./harness.js";

let toy = "";
let naive = "";
const closers: (() => void)[] = [];

beforeAll(async () => {
  buildExamples();
  buildCheck();
  const [a, b] = [await freePort(), await freePort()];
  toy = `http://localhost:${a}/?mock=1`;
  naive = `http://localhost:${b}/`;
  await spawnServer(["examples/static-server.mjs", "examples/toy-wallet", String(a)], `http://localhost:${a}/`);
  await spawnServer(["examples/static-server.mjs", "examples/naive-wallet", String(b)], naive);
});
afterAll(() => {
  killServers();
  closers.forEach((c) => c());
});

interface Json {
  exitCode: number;
  preflight: { ok: boolean; results: { id: string; status: string }[] };
  runs: { engine: string; browser: string; missing?: unknown; results: { id: string; status: string; group: string; detail: string }[] }[];
}

/**
 * Run the checker as its own process. Asynchronous, because some tests serve a page from this very process:
 * a synchronous spawn would stop that server from answering the checker.
 */
function run(url: string, extra: string[], env: Record<string, string> = {}): Promise<{ code: number | null; json: Json | null; stdout: string; stderr: string }> {
  return exec([path.join(root, "check/cli.mjs"), url, "--format", "json", ...extra], env).then((r) => {
    let json: Json | null = null;
    try {
      json = JSON.parse(r.stdout);
    } catch {
      /* not JSON: the caller looks at stdout */
    }
    return { ...r, json };
  });
}
function exec(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 280_000); // every engine, every kind of chain
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, stdout, stderr })));
  });
}
const byId = (j: Json, id: string) => j.runs[0]!.results.find((r) => r.id === id);

describe("byow-check", () => {
  for (const engine of ["chromium", "webkit", "firefox"]) {
    it(`passes the toy wallet at preflight, L0, L1 and L2 on ${engine}`, async () => {
      const { code, json } = await run(toy, ["--approve", "#approve", "--reject", "#reject", "--browser", engine]);
      expect(json).not.toBeNull();
      const all = [...json!.preflight.results, ...json!.runs.flatMap((r) => r.results)];
      expect(all.filter((r) => r.status !== "pass").map((r) => `${r.id}:${r.status}`)).toEqual([]);
      expect(json!.runs[0]!.results).toHaveLength(24);
      // One wallet, four kinds of chain: the rules about connecting and signing were asked of each.
      expect(json!.runs[0]!.results.find((r) => r.id === "L2.approve-connect")!.detail).toContain("(xrpl_connect, eip155_connect, stellar_connect, bip122_connect)");
      expect(json!.runs[0]!.results.find((r) => r.id === "L1.no-auto-sign")!.detail).toContain("eth_signTypedData_v4");
      expect(code).toBe(0);
    });
  }

  it("passes a wallet that takes two presses to say yes, and is gone the moment it is told no, on every engine", async () => {
    // The toy wallet with a step before its own, and a Reject button that closes the window in the click itself. In Firefox Playwright throws
    // from such a click, and the checker used to say that there was no button.
    const dir = path.join(root, "examples/toy-wallet");
    const twice = `<button id="unlock" hidden>Unlock</button><script>
      const [asked, unlock, approve] = ["ask", "unlock", "approve"].map((id) => document.getElementById(id));
      new MutationObserver(() => void (asked.hidden || ((approve.hidden = true), (unlock.hidden = false)))).observe(asked, { attributes: true, attributeFilter: ["hidden"] });
      unlock.onclick = () => ((unlock.hidden = true), setTimeout(() => (approve.hidden = false), 300));
      document.getElementById("reject").addEventListener("click", () => window.close());
    </script>`;
    const wallet = await listen((req, res) => {
      const { pathname } = new URL(req.url ?? "/", "http://x");
      const file = path.join(dir, pathname === "/" ? "index.html" : pathname.slice(1));
      if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return void res.writeHead(404).end();
      const html = file.endsWith(".html");
      res.writeHead(200, { "content-type": html ? "text/html; charset=utf-8" : "text/javascript" }).end(html ? fs.readFileSync(file, "utf8").replace("</body>", `${twice}</body>`) : fs.readFileSync(file));
    });
    closers.push(wallet.close);
    const { code, json } = await run(`http://localhost:${wallet.port}/?mock=1`, ["--approve", "#approve, #unlock", "--reject", "#reject", "--browser", "all"]);
    expect(json!.runs.flatMap((r) => r.results.filter((x) => x.status !== "pass").map((x) => `${r.engine} ${x.id}: ${x.detail}`))).toEqual([]);
    expect(code).toBe(0);
  });

  it("runs every engine under --browser all and says how each did", async () => {
    const { code, json } = await run(toy, ["--approve", "#approve", "--reject", "#reject", "--browser", "all"]);
    expect(json!.runs.map((r) => r.engine)).toEqual(["chromium", "webkit", "firefox"]);
    expect(code).toBe(0);
    const text = await exec([path.join(root, "check/cli.mjs"), toy, "--approve", "#approve", "--reject", "#reject", "--browser", "all", "--no-color"]);
    expect(text.stdout).toMatch(/Per engine\n {2}✓ chromium {2}24 passed\n {2}✓ webkit {4}24 passed\n {2}✓ firefox {3}24 passed\n/);
  });

  it("fails a naive wallet on the checks that protect users", async () => {
    const { code, json } = await run(naive, []);
    const failed = new Set(json!.runs[0]!.results.filter((r) => r.status === "fail").map((r) => r.id));
    const mustFail = [
      "L0.unknown-method", "L0.malformed-with-id", "L0.malformed-no-id", "L0.positional-params", "L0.oversize", "L0.ignores-non-byow",
      "L1.origin-lock", "L1.no-auto-approve", "L1.one-ui-request-per-document", "L1.unsupported-chain-before-ui", "L1.bad-params-before-ui",
      "L1.chain-outside-manifest", "L1.no-auto-sign", "L1.signature-field-refused", "L1.sign-in-memo-refused", "L1.other-network-refused", "L1.sign-in-text-refused",
    ];
    for (const id of mustFail) expect(failed, id).toContain(id);
    // One run names everything there is to fix, not just the first chain it went wrong on.
    expect(byId(json!, "L1.no-auto-sign")!.detail).toBe("xrpl_signTransaction: signed without anyone approving; personal_sign: signed without anyone approving");
    expect(code).toBe(1);
  });

  it("fails a wallet that connects well and then signs nonsense, and names every method that does", async () => {
    const script = await bundlePage("nonsense-wallet.ts");
    const page = await staticPage(`<!doctype html><title>Nonsense</title><button id="approve" hidden>Approve</button><button id="reject" hidden>Reject</button><script>${script.replaceAll("</script", "<\\/script")}</script>`);
    closers.push(page.close);
    const { code, json } = await run(`http://localhost:${page.port}/`, ["--approve", "#approve", "--reject", "#reject"]);
    expect(json!.runs[0]!.results.filter((r) => r.status === "fail").map((r) => r.id)).toEqual(["L2.approve-sign"]);
    expect(byId(json!, "L2.approve-sign")!.detail).toMatch(/^personal_sign: .*; eth_signTypedData_v4: got internal after it was approved; eth_sendTransaction: .*the wallet changed value/);
    expect(code).toBe(1);
  });

  it("fails a wallet that puts a stranger's request in front of the user, however quietly, and one whose first words a site cannot read", async () => {
    // It answers nobody but the first origin, and that hides it: the second origin's request is on the screen all the same.
    const quiet = `const info = { name: "Quiet", chains: ["xrpl:1"], methods: ["byow_info", "xrpl_connect"], versions: ["0.2"] };
      let first = null, busy = false;
      addEventListener("message", (e) => {
        const m = e.data; if (!m || m.jsonrpc !== "2.0" || typeof m.id !== "string") return;
        first ??= e.origin;
        const reply = (r) => first === e.origin && e.source.postMessage({ jsonrpc: "2.0", id: m.id, ...r }, e.origin);
        const no = (code) => reply({ error: { code, message: "no" } });
        if (Array.isArray(m.params) || typeof m.method !== "string" || /\\s/.test(m.method)) return no(-32600);
        if (m.method === "byow_info") return reply({ result: info });
        if (m.method !== "xrpl_connect") return no(-32601);
        if (m.params.chain !== "xrpl:1") return no(4300);
        if (/[^\\w-]/.test(m.params.challenge ?? "")) return no(-32602);
        if (busy) return no(4400);
        busy = true; // and now it shows the request, under the first site's name
      });`;
    const ready = `opener.postMessage({ jsonrpc: "2.0", method: "byow_ready", params: { versions: ["0.2"] } }, "*");`;
    const garbled = `opener.postMessage({ jsonrpc: "2.0", method: "byow_ready", params: ["0.2"], versions: ["0.2"] }, "*");`;
    const results = async (script: string) => {
      const page = await staticPage(`<!doctype html><title>W</title><script>${script}</script>`);
      closers.push(page.close);
      return (await run(`http://localhost:${page.port}/`, [])).json!;
    };
    expect(byId(await results(quiet + ready), "L1.origin-lock")).toMatchObject({ status: "fail", detail: expect.stringContaining("a request from a second origin") });
    expect(byId(await results(quiet + garbled), "L0.ready")).toMatchObject({ status: "fail" });
  });

  it("stops at once for a page that never speaks, and says the rest were not run", async () => {
    const t0 = Date.now();
    const page = await staticPage("<title>not a wallet</title>");
    closers.push(page.close);
    const { code, json } = await run(`http://localhost:${page.port}/`, []);
    const results = json!.runs[0]!.results;
    expect(byId(json!, "L0.ready")).toMatchObject({ status: "fail" });
    expect(results.filter((r) => r.id !== "L0.ready").every((r) => r.status === "skip" && /^not run: /.test(r.detail))).toBe(true);
    expect(results.filter((r) => r.status === "fail")).toHaveLength(1);
    expect(code).toBe(1);
    // One 15 s wait, not fifteen of them.
    expect(Date.now() - t0).toBeLessThan(45_000);
  });

  it("does not pass a manifest it never received", async () => {
    const mute = await staticPage(`<script>setInterval(() => opener.postMessage({ jsonrpc: "2.0", method: "byow_ready", params: { versions: ["0.2"] } }, "*"), 300);</script>`);
    closers.push(mute.close);
    const { code, json } = await run(`http://localhost:${mute.port}/`, []);
    expect(byId(json!, "L0.ready")).toMatchObject({ status: "pass" });
    expect(byId(json!, "L0.info")).toMatchObject({ status: "fail" });
    expect(byId(json!, "L1.manifest-clean")).toMatchObject({ status: "skip" });
    expect(code).toBe(1);
  });

  it("exits 4 with the exact install command when the browser is missing", async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "byow-no-browsers-"));
    const r = await exec([path.join(root, "check/cli.mjs"), toy, "--browser", "webkit", "--no-color"], { PLAYWRIGHT_BROWSERS_PATH: empty });
    expect(r.code).toBe(4);
    expect(r.stdout).toMatch(/npx playwright-core@\d+\.\d+\.\d+ install webkit/);
  });

  it("exits 3 at once for a wallet that is not there, with no browser started", async () => {
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const port = (s.address() as net.AddressInfo).port;
    await new Promise((r) => s.close(r));
    const t0 = Date.now();
    const { code, json } = await run(`http://127.0.0.1:${port}/`, []);
    expect(code).toBe(3);
    expect(json!.preflight.ok).toBe(false);
    expect(json!.runs).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

describe("byow-check --manual", () => {
  it("lets a person stand in for the buttons: the checker says what to do, and judges the answers as usual", async () => {
    // The toy wallet, served with a person who is only present once the checker has asked for one (Enter pressed):
    // they reject the first request they see and approve the next, a moment after the screen appears.
    const dir = path.join(root, "examples/toy-wallet");
    let present = false;
    const human = `<script>
      const asked = document.getElementById("ask");
      new MutationObserver(() => {
        if (asked.hidden) return;
        const n = Number(localStorage.getItem("human") || 0);
        localStorage.setItem("human", String(n + 1));
        setTimeout(() => document.getElementById(n === 0 ? "reject" : "approve").click(), 400);
      }).observe(asked, { attributes: true, attributeFilter: ["hidden"] });
    </script>`;
    const attended = await listen((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      const file = path.join(dir, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
      if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return void res.writeHead(404).end();
      const type = file.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript";
      const body = file.endsWith("index.html") && present ? fs.readFileSync(file, "utf8").replace("</body>", `${human}</body>`) : fs.readFileSync(file);
      res.writeHead(200, { "content-type": type, "cross-origin-opener-policy": "unsafe-none" }).end(body);
    });
    closers.push(attended.close);

    const io: IO & { stdout: string; stderr: string } = {
      stdout: "",
      stderr: "",
      out(t) {
        io.stdout += t;
      },
      err(t) {
        io.stderr += t;
      },
      env: {},
      stdoutIsTTY: false,
      stderrIsTTY: false,
      stdinIsTTY: true,
      columns: 100,
      waitForEnter: async () => void (present = true),
      headless: true,
    };
    const code = await main([`http://localhost:${attended.port}/?mock=1`, "--manual", "--format", "json"], io);
    const json = JSON.parse(io.stdout) as Json;
    expect(json.runs[0]!.results.filter((r) => r.status !== "pass").map((r) => `${r.id}:${r.status}`)).toEqual([]);
    expect(json.runs[0]!.results.map((r) => r.id)).toContain("L2.approve-connect");
    expect(io.stderr).toMatch(/Level 2 needs you/);
    expect(io.stderr).toMatch(/Reject the request in the wallet window/);
    expect(io.stderr).toMatch(/Approve the sign-in in the wallet window/);
    expect(code).toBe(0);
  });

  it("fails level 2 when the person does the opposite of what was asked", async () => {
    // The same wallet, with a person who approves everything: the reject step must fail, as it would for a wallet that cannot refuse.
    const dir = path.join(root, "examples/toy-wallet");
    let present = false;
    const eager = `<script>
      const asked = document.getElementById("ask");
      new MutationObserver(() => { if (!asked.hidden) setTimeout(() => document.getElementById("approve").click(), 400); }).observe(asked, { attributes: true, attributeFilter: ["hidden"] });
    </script>`;
    const server = await listen((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      const file = path.join(dir, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
      if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return void res.writeHead(404).end();
      const body = file.endsWith("index.html") && present ? fs.readFileSync(file, "utf8").replace("</body>", `${eager}</body>`) : fs.readFileSync(file);
      res.writeHead(200, { "content-type": file.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript", "cross-origin-opener-policy": "unsafe-none" }).end(body);
    });
    closers.push(server.close);
    let out = "";
    const io = { out: (t: string) => void (out += t), err: () => {}, env: {}, stdoutIsTTY: false, stderrIsTTY: false, stdinIsTTY: true, columns: 100, waitForEnter: async () => void (present = true), headless: true } satisfies IO;
    const code = await main([`http://localhost:${server.port}/?mock=1`, "--manual", "--format", "json"], io);
    const json = JSON.parse(out) as Json;
    expect(json.runs[0]!.results.find((r) => r.id === "L2.reject")).toMatchObject({ status: "fail" });
    expect(json.runs[0]!.results.find((r) => r.id === "L2.approve-connect")).toMatchObject({ status: "pass" });
    expect(code).toBe(1);
  });
});
