import { describe, expect, it } from "vitest";
import { EXIT, helpText, parseArgs, type Options } from "../check/args.js";

const run = (argv: string[]): Options => {
  const p = parseArgs(argv);
  if (p.kind !== "run") throw new Error(`expected a run, got ${JSON.stringify(p)}`);
  return p.options;
};
const usage = (argv: string[]): string => {
  const p = parseArgs(argv);
  if (p.kind !== "usage") throw new Error(`expected a usage error, got ${p.kind}`);
  return p.message;
};

describe("byow-check arguments", () => {
  it("takes one wallet and defaults to Chromium, text, levels 0 and 1", () => {
    expect(run(["https://w.example/"])).toMatchObject({ target: "https://w.example/", browsers: ["chromium"], all: false, manual: false, headed: false, format: "text", color: "auto" });
  });

  it("answers --help and --version wherever they are", () => {
    expect(parseArgs(["--help"]).kind).toBe("help");
    expect(parseArgs(["https://w.example/", "-h"]).kind).toBe("help");
    expect(parseArgs(["--version"]).kind).toBe("version");
    expect(parseArgs(["-v"]).kind).toBe("version");
  });

  it("reads --flag value and --flag=value alike, and ignores a bare --", () => {
    expect(run(["w", "--approve", "#a", "--reject=#r", "--format=json", "--browser", "webkit"])).toMatchObject({ approve: "#a", reject: "#r", format: "json", browsers: ["webkit"] });
    expect(run(["--", "w"]).target).toBe("w");
  });

  it("--rpc takes the URL of a node", () => {
    expect(run(["w", "--rpc", "https://rpc.example/"]).rpc).toBe("https://rpc.example/");
    expect(run(["w"]).rpc).toBeUndefined();
    for (const bad of [["w", "--rpc"], ["w", "--rpc", "nope"], ["w", "--rpc=ftp://x"]]) expect(usage(bad)).toMatch(/--rpc needs a URL/);
  });

  it("--browser all means the three engines", () => {
    expect(run(["w", "--browser", "all"])).toMatchObject({ browsers: ["chromium", "webkit", "firefox"], all: true });
  });

  it("is a usage error to give no wallet, two wallets, or an unknown option", () => {
    expect(usage([])).toMatch(/no wallet/);
    expect(usage(["a", "b"])).toMatch(/one wallet at a time/);
    expect(usage(["w", "--nope"])).toMatch(/unknown option --nope/);
    expect(usage(["w", "--json", "out.json"])).toMatch(/--json <file> is now --format json/);
  });

  it("is a usage error to give a flag a bad or missing value", () => {
    expect(usage(["w", "--browser", "ie"])).toMatch(/--browser must be/);
    expect(usage(["w", "--browser"])).toMatch(/--browser must be/);
    expect(usage(["w", "--format", "xml"])).toMatch(/--format must be/);
    expect(usage(["w", "--approve"])).toMatch(/needs a CSS selector/);
    expect(usage(["w", "--approve", "--reject", "#r"])).toMatch(/needs a CSS selector/);
  });

  it("level 2 is one way or the other, and both buttons or neither", () => {
    expect(usage(["w", "--approve", "#a"])).toMatch(/go together/);
    expect(usage(["w", "--reject", "#r"])).toMatch(/go together/);
    expect(usage(["w", "--manual", "--approve", "#a", "--reject", "#r"])).toMatch(/two ways/);
    expect(run(["w", "--manual"]).manual).toBe(true);
  });

  it("documents every exit code in --help, and the options it parses", () => {
    const help = helpText();
    for (const [name, code] of Object.entries(EXIT)) expect(help, name).toMatch(new RegExp(`^  ${code}  `, "m"));
    expect(help).toMatch(/1 wins, then 5, then 4/);
    for (const flag of ["--approve", "--reject", "--manual", "--browser", "--headed", "--format", "--no-color", "--help", "--version"]) expect(help, flag).toContain(flag);
    expect(help).toContain("wallet.example");
  });
});
