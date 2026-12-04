// How a run is written down: plain text for a person (and for a log), JSON for a program.
import { EXIT } from "./args.js";
import type { Hop } from "./preflight.js";
import { GROUP_TITLES, SPEC_VERSION, type Group, type Result, type Status } from "./rules.js";

export interface RunReport {
  engine: string;
  /** "Chromium 148.0.7778.5", or what could not be started. */
  browser: string;
  /** Set when this engine is not installed. */
  missing?: { fix: string };
  /** Set when the engine started and the checker failed inside it: a bug, or a browser that fell over. */
  crashed?: string;
  results: Result[];
}

export interface Report {
  tool: "byow-check";
  version: string;
  spec: string;
  url: string;
  date: string;
  mode: "automatic" | "manual" | "none";
  preflight: { ok: boolean; finalUrl: string | null; hops: Hop[]; results: Result[] };
  runs: RunReport[];
  summary: Summary;
  exitCode: number;
}

export interface Summary {
  passed: number;
  failed: number;
  warned: number;
  skipped: number;
}

export const tally = (results: readonly Result[]): Summary => {
  const n = (s: Status) => results.filter((r) => r.status === s).length;
  return { passed: n("pass"), failed: n("fail"), warned: n("warn"), skipped: n("skip") };
};

// --- colour ----------------------------------------------------------------------------------------

export interface Style {
  bold(s: string): string;
  dim(s: string): string;
  red(s: string): string;
  green(s: string): string;
  yellow(s: string): string;
}
const wrap = (on: boolean, open: number, close: number) => (s: string) => (on ? `\x1b[${open}m${s}\x1b[${close}m` : s);
export const styleFor = (on: boolean): Style => ({ bold: wrap(on, 1, 22), dim: wrap(on, 2, 22), red: wrap(on, 31, 39), green: wrap(on, 32, 39), yellow: wrap(on, 33, 39) });

/** Colour only for a person at a terminal, and never against NO_COLOR (https://no-color.org). */
export function wantsColor(flag: boolean | "auto", env: Record<string, string | undefined>, isTTY: boolean): boolean {
  if (flag === false || (env.NO_COLOR ?? "") !== "") return false;
  if ((env.FORCE_COLOR ?? "") !== "" && env.FORCE_COLOR !== "0") return true;
  return isTTY && env.TERM !== "dumb";
}

// --- text ------------------------------------------------------------------------------------------

const GLYPH: Record<Status, string> = { pass: "✓", fail: "✗", warn: "!", skip: "-" };
const paint = (st: Style, s: Status, text: string) => (s === "pass" ? st.green(text) : s === "fail" ? st.red(text) : s === "warn" ? st.yellow(text) : st.dim(text));

export interface TextOptions {
  style: Style;
  /** Terminal width, for deciding whether a detail fits on the line. */
  columns: number;
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const countsOf = (rs: readonly Result[]): string => {
  const t = tally(rs);
  return [`${t.passed} passed`, t.failed ? `${t.failed} failed` : "", t.warned ? plural(t.warned, "warning") : "", t.skipped ? `${t.skipped} skipped` : ""].filter(Boolean).join(", ");
};

/** Break `text` into lines of at most `width` characters, at spaces. A word longer than a line stays whole. */
export function wrapText(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

/** One group's lines, preceded by its title and tally. */
export function renderGroup(group: Group, results: readonly Result[], o: TextOptions): string {
  if (!results.length) return "";
  const { style: st } = o;
  const t = tally(results);
  const lines: string[] = [`${st.bold(GROUP_TITLES[group])}  ${t.failed ? st.red(countsOf(results)) : st.dim(countsOf(results))}`];
  const idW = Math.max(...results.map((r) => r.id.length));
  for (const r of results) {
    const mark = paint(st, r.status, GLYPH[r.status]);
    const head = `  ${mark} ${r.status === "fail" ? st.bold(r.id.padEnd(idW)) : r.id.padEnd(idW)}  ${r.status === "skip" ? st.dim(r.label) : r.label}`;
    const fits = `  X ${r.id.padEnd(idW)}  ${r.label}  ${r.detail}`.length <= o.columns;
    const detail = r.status === "fail" ? st.red(r.detail) : st.dim(r.detail);
    const under = " ".repeat(idW + 6); // under the label
    if (r.status === "pass" || r.status === "skip") {
      lines.push(fits ? `${head}  ${detail}` : `${head}\n${under}${detail}`);
      continue;
    }
    // A failure or a warning says what was seen, and a failure also why it matters, what to change and where the spec says so.
    const block = " ".repeat(6);
    const field = (name: string, text: string) => {
      const [first = "", ...rest] = wrapText(text, Math.max(40, Math.min(o.columns, 110) - block.length - 5));
      lines.push(`${block}${st.dim(name)}  ${first}`, ...rest.map((l) => `${block}     ${l}`));
    };
    lines.push(fits ? `${head}  ${detail}` : head);
    if (!fits) field("Saw", r.detail);
    if (r.status === "fail") {
      field("Why", r.why);
      field("Fix", r.fix);
      lines.push(`${block}${st.dim("See")}  ${r.doc}`);
    }
    lines.push("");
  }
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

export function renderText(report: Report, o: TextOptions): string {
  const { style: st } = o;
  const out: string[] = [];
  out.push(`${st.bold("byow-check")} ${report.version}${st.dim(`   BYOW spec ${report.spec}`)}`, "");
  out.push(`  ${st.dim("Wallet ")}  ${report.url}`);
  const many = report.runs.length > 1;
  if (!many && report.runs[0]) out.push(`  ${st.dim("Browser")}  ${report.runs[0].browser}`);
  out.push("");
  out.push(renderGroup("preflight", report.preflight.results, o), "");

  for (const run of report.runs) {
    if (many) out.push(st.bold(`── ${run.engine}`) + st.dim(`  ${run.browser}`), "");
    if (run.missing) {
      out.push(`  ${st.red("✗")} ${run.engine} is not installed, so nothing ran in it. Install it with:`, `      ${run.missing.fix}`, "");
      continue;
    }
    if (run.crashed !== undefined) {
      out.push(`  ${st.red("✗")} byow-check failed inside ${run.engine}, so its results are incomplete: ${run.crashed}`, "");
      continue;
    }
    for (const g of ["L0", "L1", "L2"] as const) {
      const block = renderGroup(g, run.results.filter((r) => r.group === g), o);
      if (block) out.push(block, "");
    }
  }

  if (!report.preflight.ok) out.push(st.dim("  Nothing was run in a browser."), "");
  const ran = report.runs.filter((r) => !r.missing && r.crashed === undefined);
  const l2Skipped = ran.some((r) => r.results.some((x) => x.group === "L2" && x.status === "skip" && /pass --approve/.test(x.detail)));
  if (many) {
    out.push(st.bold("Per engine"));
    const w = Math.max(...report.runs.map((r) => r.engine.length));
    for (const r of report.runs) {
      const t = tally(r.results);
      const broken = !!r.missing || r.crashed !== undefined || t.failed > 0;
      const line = r.missing ? "not installed" : r.crashed !== undefined ? "the checker failed inside it" : countsOf(r.results);
      out.push(`  ${paint(st, broken ? "fail" : "pass", broken ? "✗" : "✓")} ${r.engine.padEnd(w)}  ${line}`);
    }
    out.push("");
  }
  const s = report.summary;
  if (report.exitCode === EXIT.ok) out.push(`${st.green("✓")} ${st.bold(`${plural(s.passed, "check")} passed`)}${s.skipped ? st.dim(`, ${s.skipped} skipped`) : ""}${s.warned ? st.yellow(`, ${plural(s.warned, "warning")}`) : ""}`);
  else if (report.exitCode === EXIT.noBrowser) out.push(`${st.red("✗")} ${st.bold("a browser is missing")}${st.dim(`, ${s.passed} passed, ${s.failed} failed`)}`);
  else if (report.exitCode === EXIT.crashed) out.push(`${st.red("✗")} ${st.bold("byow-check failed")}${st.dim(`, ${s.passed} passed, ${s.failed} failed`)}`);
  else out.push(`${st.red("✗")} ${st.bold(`${s.failed} failed`)}${st.dim(`, ${s.passed} passed${s.skipped ? `, ${s.skipped} skipped` : ""}`)}`);
  if (l2Skipped) out.push(st.dim("  Level 2 did not run. Add --approve <css> --reject <css>, or --manual."));
  return out.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";
}

// --- json ------------------------------------------------------------------------------------------

export const renderJson = (report: Report): string => JSON.stringify(report, null, 2) + "\n";
