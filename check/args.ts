import { VERSION } from "./version.js";

export const ENGINES = ["chromium", "webkit", "firefox"] as const;
export type Engine = (typeof ENGINES)[number];

export interface Options {
  /** What the person typed: a URL or a bare domain. */
  target: string;
  browsers: Engine[];
  /** True for `--browser all`. */
  all: boolean;
  approve?: string;
  reject?: string;
  manual: boolean;
  headed: boolean;
  /** An EVM node, to check a smart account's sign-in with. */
  rpc?: string;
  format: "text" | "json";
  color: boolean | "auto";
}

export type Parsed = { kind: "help" } | { kind: "version" } | { kind: "run"; options: Options } | { kind: "usage"; message: string };

export const EXIT = { ok: 0, failed: 1, usage: 2, refused: 3, noBrowser: 4, crashed: 5 } as const;

export const helpText = (): string => `byow-check ${VERSION}: does this wallet speak BYOW?

Usage
  npx byow-check@latest <wallet-url> [flags]

  <wallet-url>   a wallet URL (https, or http://localhost while developing), or a bare
                 domain such as wallet.example, which means its front door,
                 https://wallet.example/.well-known/byow

Examples
  byow-check http://localhost:5174/ --approve '#approve' --reject '#reject'
  byow-check https://wallet.example/                  levels 0 and 1, nobody needed
  byow-check wallet.example --manual                  you click Approve and Reject yourself
  byow-check https://wallet.example/ --browser all --format json > report.json

Options
  --approve <css>   the wallet's Approve button   (level 2, automatic; needs --reject)
                    if it takes several, all of them: '#unlock, #approve'
  --reject <css>    the wallet's Reject button    (level 2, automatic; needs --approve)
  --manual          level 2 with a person: a visible browser opens the wallet and this
                    tells you what to click. For passkey and hardware wallets.
  --rpc <url>       an EVM node for the wallet's EVM chain. Only needed for level 2 of a smart
                    account, whose sign-in nobody but its contract can check
  --browser <b>     chromium (default), webkit, firefox, or all
  --headed          show the browser for levels 0 and 1 as well
  --format <f>      text (default) or json
  --no-color        plain output (NO_COLOR is honoured too)
  -h, --help        this text
  -v, --version     the version

Levels
  L0  handshake and messages      nobody needed
  L1  safety before any UI        nobody needed
  L2  interactive                 --approve and --reject, or --manual

Exit codes
  0  every check that ran passed
  1  a check failed (or the wallet page sends a COOP that cuts it off)
  2  usage error
  3  the wallet URL was refused or could not be reached
  4  a browser is not installed (the message says how to install it)
  5  byow-check itself failed: a bug, please report it
  When more than one applies, 1 wins, then 5, then 4.

Spec    https://github.com/byow-protocol/byow/blob/main/SPEC.md
Issues  https://github.com/byow-protocol/byow/issues
`;

const usage = (message: string): Parsed => ({ kind: "usage", message });

export function parseArgs(argv: readonly string[]): Parsed {
  const o: Options = { target: "", browsers: ["chromium"], all: false, manual: false, headed: false, format: "text", color: "auto" };
  const list = [...argv];
  const valueOf = (flag: string, inline: string | undefined): string | undefined => (inline !== undefined ? inline : list.shift());
  let sawTarget = false;
  while (list.length) {
    const raw = list.shift()!;
    if (raw === "--") continue;
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    switch (flag) {
      case "-h":
      case "--help":
        return { kind: "help" };
      case "-v":
      case "--version":
        return { kind: "version" };
      case "--manual":
        o.manual = true;
        break;
      case "--headed":
        o.headed = true;
        break;
      case "--no-color":
        o.color = false;
        break;
      case "--approve":
      case "--reject": {
        const v = valueOf(flag, inline);
        if (v === undefined || v === "" || v.startsWith("--")) return usage(`${flag} needs a CSS selector, for example ${flag} '#${flag.slice(2)}'`);
        o[flag === "--approve" ? "approve" : "reject"] = v;
        break;
      }
      case "--rpc": {
        const v = valueOf(flag, inline);
        if (v === undefined || !/^https?:\/\/./.test(v)) return usage(`--rpc needs a URL (got ${v === undefined ? "nothing" : `"${v}"`})`);
        o.rpc = v;
        break;
      }
      case "--browser": {
        const v = valueOf(flag, inline);
        if (v === "all") {
          o.browsers = [...ENGINES];
          o.all = true;
        } else if ((ENGINES as readonly string[]).includes(v ?? "")) {
          o.browsers = [v as Engine];
          o.all = false;
        } else return usage(`--browser must be chromium, webkit, firefox or all (got ${v === undefined ? "nothing" : `"${v}"`})`);
        break;
      }
      case "--format": {
        const v = valueOf(flag, inline);
        if (v !== "text" && v !== "json") return usage(`--format must be text or json (got ${v === undefined ? "nothing" : `"${v}"`})`);
        o.format = v;
        break;
      }
      default:
        if (flag === "--json") return usage("--json <file> is now --format json, which writes the report to stdout: redirect it (> report.json)");
        if (flag.startsWith("-")) return usage(`unknown option ${flag}. Try byow-check --help`);
        if (sawTarget) return usage(`one wallet at a time: got both "${o.target}" and "${raw}"`);
        o.target = raw;
        sawTarget = true;
    }
  }
  if (!sawTarget) return usage("no wallet given. Usage: byow-check <wallet-url> [options]   (byow-check --help)");
  if (o.manual && (o.approve !== undefined || o.reject !== undefined)) return usage("--manual and --approve/--reject are two ways to run level 2. Use one");
  if ((o.approve === undefined) !== (o.reject === undefined)) return usage("--approve and --reject go together: level 2 needs both buttons");
  return { kind: "run", options: o };
}
