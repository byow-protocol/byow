// byow-protocol is the protocol SDK and byow-check is the checker, two packages from one repo. The SDK has to stay lean:
// a site that installs it must not download a browser driver or the checker's bundle.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
const sdk = read("package.json");
const checker = read("check/package.json");

describe("byow-protocol, the SDK", () => {
  // Checking a signature takes a curve and a hash, and those are not things to write ourselves. noble's two packages are audited
  // and depend on nothing else. They are ordinary dependencies because a site may already hold an older major of them (viem
  // and ethers pin their own), whose defaults differ: a peer would resolve to that one.
  it("depends on two audited crypto packages and nothing else, has no command, and leaves the chain libraries to the site", () => {
    expect(sdk.name).toBe("byow-protocol");
    expect(Object.keys(sdk.dependencies).sort()).toEqual(["@noble/curves", "@noble/hashes"]);
    expect(sdk.bin).toBeUndefined();
    expect(sdk.peerDependencies).toEqual({ xrpl: "^4.0.0 || ^5.0.0", "@scure/btc-signer": "^2.0.0" });
    expect(sdk.peerDependenciesMeta).toEqual({ xrpl: { optional: true }, "@scure/btc-signer": { optional: true } });
  });

  it("needs a chain library only for that chain: EVM and Stellar need none", () => {
    const outside = (dir: string) => new Set(fs.readdirSync(path.join(root, dir)).flatMap((f) => [...fs.readFileSync(path.join(root, dir, f), "utf8").matchAll(/ from "([^".][^"]*)";/g)].map((m) => m[1]!.split("/").slice(0, m[1]!.startsWith("@") ? 2 : 1).join("/"))));
    const noble = ["@noble/curves", "@noble/hashes"];
    expect([...outside("src/evm")].sort()).toEqual(noble);
    expect([...outside("src/stellar")].sort()).toEqual(noble);
    expect([...outside("src/bitcoin")].sort()).toEqual([...noble, "@scure/btc-signer"]);
    expect([...outside("src/xrpl")]).toEqual(["xrpl"]);
  });

  it("ships its build, the docs and the licence, and nothing of the checker", () => {
    expect(sdk.files).toEqual(["dist", "README.md", "SPEC.md", "SECURITY.md", "LICENSE"]);
    expect(JSON.stringify(sdk.files)).not.toMatch(/check/);
  });

  it("the wire, the site SDK and the wallet kit import nothing at all from outside", () => {
    const files = ["src/index.ts", "src/protocol.ts", "src/signin.ts", "src/link.ts", "src/mailbox.ts", ...["src/site", "src/wallet"].flatMap((d) => fs.readdirSync(path.join(root, d)).map((f) => `${d}/${f}`))];
    for (const f of files) {
      const from = [...fs.readFileSync(path.join(root, f), "utf8").matchAll(/^(?:import|export)[^;]*? from "([^"]+)";/gm)].filter((m) => !/^(?:import|export) type/.test(m[0])).map((m) => m[1]!);
      expect(from.filter((x) => !x.startsWith(".")), f).toEqual([]);
      // ...nor from a chain's folder: the core does not know that chains exist.
      expect(from.filter((x) => /\/(xrpl|evm|stellar|bitcoin)\//.test(x)), f).toEqual([]);
    }
  });

  it("points every export at the build, and at a file that has a source", () => {
    for (const [name, target] of Object.entries<any>(sdk.exports)) {
      const files: string[] = typeof target === "string" ? [target] : Object.values(target);
      for (const f of files) expect(f, name).toMatch(/^\.\/(dist\/|package\.json$)/);
      for (const f of files.filter((x) => x.endsWith(".js"))) expect(fs.existsSync(path.join(root, f.replace("./dist/", "src/").replace(/\.js$/, ".ts"))), `${name} -> ${f}`).toBe(true);
    }
  });
});

describe("byow-check, the checker", () => {
  it("is its own package, with the one dependency and one command", () => {
    expect(checker.name).toBe("byow-check");
    expect(Object.keys(checker.dependencies)).toEqual(["playwright-core"]);
    expect(checker.bin).toEqual({ "byow-check": "./cli.mjs" });
    expect(checker.repository).toMatchObject({ url: "git+https://github.com/byow-protocol/byow.git", directory: "check" });
    expect(checker.author).toBe("BYOW contributors");
    expect(checker.license).toBe("MIT");
  });

  it("ships the command, the bundle and a README, and nothing else", () => {
    expect(checker.files).toEqual(["cli.mjs", "dist", "README.md"]);
    expect(fs.existsSync(path.join(root, "check/cli.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(root, "check/README.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, "check/LICENSE"))).toBe(true);
  });
});
