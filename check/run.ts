// byow-check: drives a real browser against a wallet and reports conformance with the BYOW spec.
//   Preflight  the URL is allowed, loads, and does not cut window.opener (COOP)
//   L0         handshake and message hygiene: nobody needed
//   L1         safety behaviours that must hold before any UI: nobody needed
//   L2         interactive: --approve/--reject selectors, or --manual with a person
// Exit codes are in args.ts and documented in --help.
import { EXIT, helpText, parseArgs, type Engine, type Options } from "./args.js";
import { BrowserMissing } from "./browser.js";
import { runChecks, type Interactive, type State } from "./checks.js";
import { UsageError, preflight, resolveTarget } from "./preflight.js";
import { renderJson, renderText, styleFor, tally, wantsColor, type Report, type RunReport } from "./report.js";
import { SPEC_VERSION, type Result } from "./rules.js";
import type { Session } from "./session.js";
import { VERSION } from "./version.js";

/** Everything the checker touches outside itself, so a test can drive main() without a terminal. */
export interface IO {
  out(text: string): void;
  err(text: string): void;
  env: Record<string, string | undefined>;
  stdoutIsTTY: boolean;
  stderrIsTTY: boolean;
  stdinIsTTY: boolean;
  columns: number;
  /** Resolves when the person presses Enter. */
  waitForEnter(): Promise<void>;
  /** For tests: never open a visible window, not even for --manual. */
  headless?: boolean;
}

export function realIO(): IO {
  return {
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
    env: process.env,
    stdoutIsTTY: !!process.stdout.isTTY,
    stderrIsTTY: !!process.stderr.isTTY,
    stdinIsTTY: !!process.stdin.isTTY,
    columns: process.stdout.columns || 100,
    waitForEnter: () =>
      new Promise((resolve) => {
        process.stdin.resume();
        process.stdin.once("data", () => {
          process.stdin.pause();
          resolve();
        });
      }),
  };
}

export async function main(argv: string[], io: IO = realIO()): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.kind === "help") return io.out(helpText()), EXIT.ok;
  if (parsed.kind === "version") return io.out(`${VERSION}\n`), EXIT.ok;
  if (parsed.kind === "usage") return io.err(`byow-check: ${parsed.message}\n`), EXIT.usage;
  const o = parsed.options;
  if (o.manual && !io.stdinIsTTY) return io.err(`byow-check: --manual needs a person at a terminal, and stdin is not one\n`), EXIT.usage;

  let target: URL;
  try {
    target = resolveTarget(o.target);
  } catch (e) {
    if (e instanceof UsageError) return io.err(`byow-check: ${e.message}\n`), EXIT.usage;
    throw e;
  }

  try {
    return await run(o, target, io);
  } catch (e) {
    io.err(`byow-check: it failed on its own, which is a bug. Please report it at https://github.com/byow-protocol/byow/issues\n${(e as Error).stack ?? e}\n`);
    return EXIT.crashed;
  }
}

async function run(o: Options, target: URL, io: IO): Promise<number> {
  const st = styleFor(wantsColor(o.color, io.env, io.stdoutIsTTY));
  const text = o.format === "text";
  const progress = (id: string) => io.stderrIsTTY && text && io.err(`\r\x1b[2K${st.dim(`  running ${id}`)}`);
  const clearProgress = () => io.stderrIsTTY && text && io.err("\r\x1b[2K");

  const pf = await preflight(target);
  const runs: RunReport[] = [];
  if (!pf.stop) {
    for (const engine of o.browsers) runs.push(await runEngine(engine, o, target, io, progress, clearProgress));
  }

  const all: Result[] = [...pf.results, ...runs.flatMap((r) => r.results)];
  const failed = all.some((r) => r.status === "fail");
  // When more than one applies: a failed check, then a crash of the checker, then a missing browser.
  const exitCode =
    pf.stop === "refused" || pf.stop === "unreachable" ? EXIT.refused : failed || pf.stop === "coop" ? EXIT.failed : runs.some((r) => r.crashed !== undefined) ? EXIT.crashed : runs.some((r) => r.missing) ? EXIT.noBrowser : EXIT.ok;
  const last = pf.hops[pf.hops.length - 1];
  const report: Report = {
    tool: "byow-check",
    version: VERSION,
    spec: SPEC_VERSION,
    url: target.href,
    date: new Date().toISOString(),
    mode: o.manual ? "manual" : o.approve !== undefined ? "automatic" : "none",
    preflight: { ok: !pf.stop, finalUrl: last?.url ?? null, hops: pf.hops, results: pf.results },
    runs,
    summary: tally(all),
    exitCode,
  };
  io.out(text ? renderText(report, { style: st, columns: io.columns }) : renderJson(report));
  return exitCode;
}

async function runEngine(engine: Engine, o: Options, target: URL, io: IO, progress: (id: string) => void, clearProgress: () => void): Promise<RunReport> {
  const { Session } = await import("./session.js");
  const state: State = {};
  const say = (message: string) => io.err(`\n  Your turn  ${message}\n\n`);
  const interactive: Interactive = o.manual ? { mode: "manual", say } : o.approve !== undefined ? { mode: "auto", approve: o.approve, reject: o.reject! } : { mode: "off" };
  const rpc = o.rpc === undefined ? {} : { rpc: o.rpc };
  let session: Session | undefined;
  try {
    session = await Session.start(engine, target, { headed: o.headed });
    let browser = session.browserName;
    const results = await runChecks({ s: session, state, interactive, ...rpc }, o.manual ? ["L0", "L1"] : ["L0", "L1", "L2"], progress);
    if (o.manual) {
      if (!state.blocked) {
        await session.close();
        session = undefined;
        clearProgress();
        io.err("\n  Levels 0 and 1 are done. Level 2 needs you.\n  The wallet opens in a visible browser: first you reject a sign-in, then you approve one for each kind of chain the wallet has, and then a signature for each way it signs. None of them can do anything.\n  Press Enter to start. ");
        await io.waitForEnter();
        session = await Session.start(engine, target, { headed: !io.headless, manual: !io.headless });
        if (session.browserName !== browser) browser = `${browser}; level 2 in ${session.browserName}`;
      }
      results.push(...(await runChecks({ s: session!, state, interactive, ...rpc }, ["L2"], progress)));
    }
    clearProgress();
    return { engine, browser, results };
  } catch (e) {
    clearProgress();
    if (e instanceof BrowserMissing) return { engine, browser: "not installed", missing: { fix: e.fix }, results: [] };
    // One engine falling over must not discard what the others found: say so, keep the stack for a bug report, go on.
    io.err(`${(e as Error).stack ?? e}\n`);
    return { engine, browser: "failed", crashed: ((e as Error).message ?? String(e)).split("\n")[0]!.slice(0, 200), results: [] };
  } finally {
    await session?.close();
  }
}

