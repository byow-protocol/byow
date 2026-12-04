import { describe, expect, it } from "vitest";
import { EXIT } from "../check/args.js";
import { renderJson, renderText, styleFor, tally, wantsColor, wrapText, type Report } from "../check/report.js";
import { result } from "../check/rules.js";

const plain = { style: styleFor(false), columns: 100 };
const report = (over: Partial<Report> = {}): Report => ({
  tool: "byow-check",
  version: "9.9.9",
  spec: "0.2",
  url: "https://w.example/",
  date: "2026-12-04T00:00:00.000Z",
  mode: "none",
  preflight: { ok: true, finalUrl: "https://w.example/", hops: [], results: [result("P.url", "pass", "https, no credentials")] },
  runs: [
    {
      engine: "chromium",
      browser: "Chromium 151",
      results: [
        result("L0.ready", "pass", "from https://w.example"),
        result("L1.origin-lock", "fail", "answered a request from a second origin (https://evil.example)"),
        result("L2.reject", "skip", "pass --approve and --reject, or --manual, to run interactive checks"),
      ],
    },
  ],
  summary: { passed: 2, failed: 1, warned: 0, skipped: 1 },
  exitCode: EXIT.failed,
  ...over,
});

describe("colour", () => {
  it("only for a person at a terminal, never against NO_COLOR, and when forced", () => {
    expect(wantsColor("auto", {}, true)).toBe(true);
    expect(wantsColor("auto", {}, false)).toBe(false);
    expect(wantsColor("auto", { NO_COLOR: "1" }, true)).toBe(false);
    expect(wantsColor("auto", { NO_COLOR: "" }, true)).toBe(true); // an empty NO_COLOR does not count
    expect(wantsColor("auto", { TERM: "dumb" }, true)).toBe(false);
    expect(wantsColor(false, {}, true)).toBe(false);
    expect(wantsColor("auto", { FORCE_COLOR: "1" }, false)).toBe(true);
    expect(wantsColor("auto", { FORCE_COLOR: "1", NO_COLOR: "1" }, false)).toBe(false);
    expect(wantsColor("auto", { FORCE_COLOR: "0" }, false)).toBe(false);
  });
});

describe("the text report", () => {
  it("has no escape codes in plain mode, and no emoji at all", () => {
    const text = renderText(report(), plain);
    expect(text).not.toContain("\x1b");
    expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it("starts with the tool, the version, the wallet and the browser", () => {
    const lines = renderText(report(), plain).split("\n");
    expect(lines[0]).toBe("byow-check 9.9.9   BYOW spec 0.2");
    expect(lines.join("\n")).toMatch(/Wallet\s+https:\/\/w\.example\//);
    expect(lines.join("\n")).toMatch(/Browser\s+Chromium 151/);
  });

  it("groups by level with a count each, one line per result with glyph, rule id and label", () => {
    const text = renderText(report(), plain);
    expect(text).toMatch(/^L0  Handshake and messages  1 passed$/m);
    expect(text).toMatch(/^L1  Safety before any UI  0 passed, 1 failed$/m);
    expect(text).toMatch(/^L2  Interactive  0 passed, 1 skipped$/m);
    expect(text).toMatch(/^ {2}✓ L0\.ready {2}Announces byow_ready with its versions {2}from https:\/\/w\.example$/m);
    expect(text).toMatch(/^ {2}- L2\.reject /m);
  });

  it("gives a failure why, the fix and a link to the spec, and a pass none of them", () => {
    const text = renderText(report(), plain);
    const block = text.slice(text.indexOf("✗ L1.origin-lock"), text.indexOf("L2  Interactive"));
    expect(block).toMatch(/Why {2}If the opener navigates away/);
    expect(block).toMatch(/Fix {2}Lock onto the first request/);
    expect(block).toMatch(/See {2}https:\/\/github\.com\/byow-protocol\/byow\/blob\/main\/SPEC\.md#74-origin-pinning/);
    expect(text.slice(0, text.indexOf("✗ L1.origin-lock"))).not.toMatch(/Why /);
  });

  it("ends with one summary line, and says level 2 did not run", () => {
    const text = renderText(report(), plain);
    expect(text).toMatch(/✗ 1 failed, 2 passed, 1 skipped\n/);
    expect(text).toMatch(/Level 2 did not run\. Add --approve <css> --reject <css>, or --manual\.\n$/);
    const ok = report({ exitCode: EXIT.ok, summary: { passed: 22, failed: 0, warned: 0, skipped: 0 }, runs: [{ engine: "chromium", browser: "Chromium 151", results: [result("L0.ready", "pass", "x")] }] });
    expect(renderText(ok, plain)).toMatch(/✓ 22 checks passed\n$/);
  });

  it("puts a detail that does not fit on the next line, aligned under the label", () => {
    const narrow = renderText(report(), { style: styleFor(false), columns: 60 });
    expect(narrow).toMatch(/✓ L0\.ready {2}Announces byow_ready with its versions\n {14}from https:\/\/w\.example\n/);
  });

  it("paints with colour when asked, and the same words", () => {
    const coloured = renderText(report(), { style: styleFor(true), columns: 100 });
    expect(coloured).toContain("\x1b[");
    expect(coloured.replace(/\x1b\[[0-9;]*m/g, "")).toBe(renderText(report(), plain));
  });

  it("prints a block per engine and a per-engine summary for several", () => {
    const run = (engine: string, status: "pass" | "fail") => ({ engine, browser: `${engine} 1`, results: [result("L0.ready", status, "x")] });
    const r = report({ runs: [run("chromium", "pass"), run("webkit", "fail"), { engine: "firefox", browser: "not installed", missing: { fix: "npx playwright-core@1.0.0 install firefox" }, results: [] }] });
    const text = renderText(r, plain);
    expect(text).toMatch(/── chromium/);
    expect(text).toMatch(/── webkit/);
    expect(text).toMatch(/firefox is not installed.*\n\s+npx playwright-core@1\.0\.0 install firefox/);
    expect(text).toMatch(/Per engine\n {2}✓ chromium {2}1 passed\n {2}✗ webkit {4}0 passed, 1 failed\n {2}✗ firefox {3}not installed\n/);
  });

  it("says when the checker fell over inside one engine, and still reports the others", () => {
    const r = report({
      exitCode: EXIT.crashed,
      summary: { passed: 1, failed: 0, warned: 0, skipped: 0 },
      runs: [
        { engine: "chromium", browser: "Chromium 151", results: [result("L0.ready", "pass", "x")] },
        { engine: "webkit", browser: "failed", crashed: "browser has been closed", results: [] },
      ],
    });
    const text = renderText(r, plain);
    expect(text).toMatch(/byow-check failed inside webkit, so its results are incomplete: browser has been closed/);
    expect(text).toMatch(/Per engine\n {2}✓ chromium {2}1 passed\n {2}✗ webkit {4}the checker failed inside it\n/);
    expect(text).toMatch(/✗ byow-check failed, 1 passed, 0 failed\n/);
  });

  it("says nothing ran in a browser when preflight stopped", () => {
    const stopped = report({ preflight: { ok: false, finalUrl: null, hops: [], results: [result("P.reachable", "fail", "connection refused: nothing is listening there")] }, runs: [], exitCode: EXIT.refused });
    expect(renderText(stopped, plain)).toMatch(/Nothing was run in a browser\./);
  });
});

describe("the JSON report", () => {
  it("has stable keys, and everything a script needs for each result", () => {
    const json = JSON.parse(renderJson(report()));
    expect(Object.keys(json)).toEqual(["tool", "version", "spec", "url", "date", "mode", "preflight", "runs", "summary", "exitCode"]);
    expect(Object.keys(json.runs[0])).toEqual(["engine", "browser", "results"]);
    expect(Object.keys(json.runs[0].results[1])).toEqual(["id", "group", "label", "status", "detail", "why", "fix", "doc"]);
    expect(json.runs[0].results[1]).toMatchObject({ id: "L1.origin-lock", group: "L1", status: "fail" });
    expect(json.summary).toEqual({ passed: 2, failed: 1, warned: 0, skipped: 1 });
    expect(json.exitCode).toBe(1);
  });
});

describe("helpers", () => {
  it("tallies every status", () => {
    expect(tally([result("L0.ready", "pass", ""), result("L0.info", "fail", ""), result("P.coop", "warn", ""), result("L2.reject", "skip", "")])).toEqual({ passed: 1, failed: 1, warned: 1, skipped: 1 });
  });

  it("wraps at spaces, and never breaks a word", () => {
    expect(wrapText("aaa bbb ccc ddd", 7)).toEqual(["aaa bbb", "ccc ddd"]);
    expect(wrapText("a-very-long-url-that-does-not-fit", 10)).toEqual(["a-very-long-url-that-does-not-fit"]);
    expect(wrapText("", 10)).toEqual([]);
  });
});
