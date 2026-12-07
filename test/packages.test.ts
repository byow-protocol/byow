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
  it("has no runtime dependencies and no command, and xrpl stays an optional peer", () => {
    expect(sdk.name).toBe("byow-protocol");
    expect(sdk.dependencies).toBeUndefined();
    expect(sdk.bin).toBeUndefined();
    expect(sdk.peerDependencies).toEqual({ xrpl: "^4.0.0 || ^5.0.0" });
    expect(sdk.peerDependenciesMeta).toEqual({ xrpl: { optional: true } });
  });

  it("ships its build, the docs and the licence, and nothing of the checker", () => {
    expect(sdk.files).toEqual(["dist", "README.md", "SPEC.md", "SECURITY.md", "LICENSE"]);
    expect(JSON.stringify(sdk.files)).not.toMatch(/check/);
  });

  it("points every export at the build", () => {
    for (const [name, target] of Object.entries<any>(sdk.exports)) {
      const files: string[] = typeof target === "string" ? [target] : Object.values(target);
      for (const f of files) expect(f, name).toMatch(/^\.\/(dist\/|package\.json$)/);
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
