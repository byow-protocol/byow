// byow-check's rule ids and its links into SPEC.md are its public interface. These tests keep them honest.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CHECK_IDS } from "../check/checks.js";
import { RULES, SPEC_URL, docUrl, result, ruleFor } from "../check/rules.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const spec = fs.readFileSync(path.join(root, "SPEC.md"), "utf8");

/** GitHub's heading anchors: the text without markup, lower-cased, punctuation dropped, spaces to hyphens. */
const slug = (heading: string): string =>
  heading
    .replace(/`/g, "")
    .replace(/\*\*/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_ -]/gu, "")
    .replace(/ /g, "-");
const anchors = new Set(spec.split("\n").filter((l) => /^#{1,6} /.test(l)).map((l) => slug(l.replace(/^#+ /, ""))));

describe("byow-check's rules", () => {
  it("has one rule for every check, and a check for every rule that is not preflight", () => {
    const ruleIds = RULES.filter((r) => r.group !== "preflight").map((r) => r.id);
    expect([...CHECK_IDS].sort()).toEqual([...ruleIds].sort());
  });

  it("has unique ids that start with their group, and a label, a reason and a fix for each", () => {
    expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length);
    for (const r of RULES) {
      expect(r.id.startsWith(`${r.group === "preflight" ? "P" : r.group}.`), r.id).toBe(true);
      expect(r.id, r.id).toMatch(/^[PL][0-2]?\.[a-z0-9-]+$/);
      expect(r.label.length, r.id).toBeGreaterThan(8);
      expect(r.label.length, `${r.id} label is short enough for one line`).toBeLessThanOrEqual(44);
      expect(r.why.length, r.id).toBeGreaterThan(20);
      expect(r.fix.length, r.id).toBeGreaterThan(20);
    }
  });

  it("links every rule to a heading that exists in SPEC.md", () => {
    for (const r of RULES) expect(anchors.has(r.spec), `${r.id} -> #${r.spec}`).toBe(true);
  });

  it("builds the link from the repository's SPEC on main", () => {
    expect(SPEC_URL).toBe("https://github.com/byow-protocol/byow/blob/main/SPEC.md");
    expect(docUrl(ruleFor("L1.origin-lock"))).toBe(`${SPEC_URL}#74-origin-pinning`);
  });

  it("a result carries what a failure block needs", () => {
    expect(result("L1.origin-lock", "fail", "answered a second origin")).toMatchObject({
      id: "L1.origin-lock",
      group: "L1",
      status: "fail",
      detail: "answered a second origin",
      doc: `${SPEC_URL}#74-origin-pinning`,
    });
    expect(() => ruleFor("L9.nope")).toThrow();
  });
});
