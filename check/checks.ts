// The checks themselves. Each one is an id from rules.ts and a function that drives the wallet and says what it saw.
// A check may share the strict parsers in src/protocol.ts and the verifier, and never the site SDK: if it did,
// a bug in the SDK would pass its own check.
import { WIRE_ERRORS, chainFamily, hasUnsafeText, parseManifest, parseMessage, type Manifest, type WireErrorCode } from "../src/protocol.js";
import { FAMILIES, PAY, type Family } from "./families.js";
import { result, ruleFor, type Group, type Result, type Status } from "./rules.js";
import type { Session } from "./session.js";
import { request } from "./wire.js";

type Outcome = [Status, string];

/** What the checks learn along the way, shared by every session of one engine's run. */
export interface State {
  manifest?: Manifest;
  /** byow_info's raw result, kept so a manifest that fails to parse can still be read for hidden characters. */
  rawInfo?: unknown;
  /** The account each family proved, for the checks that ask for a signature by it. */
  accounts?: Record<string, string>;
  /** Set when nothing more can be learned (the wallet never spoke): every later check is then not run, not repeated into timeouts. */
  blocked?: string;
}

export type Interactive =
  | { mode: "off" }
  | { mode: "auto"; approve: string; reject: string }
  /** A person is at the keyboard: `say` tells them what to do in the wallet window. */
  | { mode: "manual"; say(message: string): void };

export interface Ctx {
  s: Session;
  state: State;
  interactive: Interactive;
  /** An EVM node, to check the sign-in of a smart account with. */
  rpc?: string;
}

/** How long a person gets to act on a prompt: they may have to unlock the wallet first. */
export const MANUAL_WAIT_MS = 5 * 60_000;

const nameOf = new Map<number, string>(Object.entries(WIRE_ERRORS).map(([n, c]) => [c, n]));
/** Errors travel as integers. This reads the raw number, so a wallet that sends a string or an unknown code is named as such. */
const errCode = (res: any): string => {
  if (!res) return "(no response)";
  if (res.jsonrpc !== "2.0") return "(not JSON-RPC 2.0)";
  const read = parseMessage(res); // as a site reads it: a result beside an error, say, is neither
  if (read.kind === "malformed") return `(not a message a site would read: ${read.why})`;
  if ("error" in res) return typeof res.error?.code === "number" ? nameOf.get(res.error.code) ?? `unknown code ${res.error.code}` : `non-integer code ${JSON.stringify(res.error?.code)}`;
  return "result" in res ? "(ok)" : "(neither result nor error)";
};

/** A ledger that no network reaches for centuries: a transaction that may wait for it is good wherever its other numbers fit. */
const FAR_LEDGER = 4_000_000_000;

const toHex = (t: string) => Buffer.from(t, "utf8").toString("hex").toUpperCase();
const NEVER_READY: Outcome = ["fail", "the wallet never said ready"];
/** Nine times in ten it is the command line that is wrong, and not the wallet. */
const noButton = (flag: string, css: string): Outcome => ["fail", `nothing that can be seen in the wallet window matches ${flag} ${css}. Look at the selector first. If it is right, the wallet did not put this request in front of the user`];

const offers = (c: Ctx, m: string) => !!c.state.manifest?.methods.includes(m);
const chainIn = (c: Ctx, family: string) => c.state.manifest?.chains.find((x) => chainFamily(x) === family);

/** A family this wallet has a chain and a method of, with that chain. */
interface Offered extends Family {
  chain: string;
}
const offered = (c: Ctx): Offered[] =>
  FAMILIES.flatMap((f) => {
    const chain = chainIn(c, f.family);
    return chain !== undefined && [f.connect, ...f.signs.map((s) => s.method)].some((m) => offers(c, m)) ? [{ ...f, chain }] : [];
  });

/** Something to ask a wallet: the method it needs to offer, and the question. */
type Question = [method: string, ask: () => Promise<Outcome>];
/**
 * Put a question to a wallet for each family it offers, and for each method it offers of those. Every failure is reported, so
 * one run shows all there is to fix. `nothing` says why when there was nothing to ask.
 */
async function each(c: Ctx, nothing: string, questions: (f: Offered) => Question[]): Promise<Outcome> {
  if (!c.state.manifest) return ["skip", "not run: no valid manifest (see L0.info)"];
  const families = offered(c);
  if (!families.length) return ["skip", "not run: the wallet offers no chain family this checker knows"];
  const asked = families.flatMap(questions).filter(([method]) => offers(c, method));
  const failed: string[] = [];
  let seen = "";
  for (const [method, ask] of asked) {
    const r = await ask();
    if (r === NEVER_READY) return r;
    if (r[0] === "pass") seen = r[1];
    else failed.push(asked.length > 1 ? `${method}: ${r[1]}` : r[1]);
  }
  if (failed.length) return ["fail", failed.join("; ")];
  return asked.length ? ["pass", asked.length > 1 ? `${seen} (${asked.map(([method]) => method).join(", ")})` : seen] : ["skip", nothing];
}
const NO_CONNECT = "the wallet offers no connect method";
const NOTHING_SIGNS = "the wallet offers nothing that signs";
const eachConnect = (c: Ctx, ask: (f: Offered) => Promise<Outcome>) => each(c, NO_CONNECT, (f) => [[f.connect, () => ask(f)]]);
/** Rules about a transaction's own fields exist only on the XRP Ledger. */
const eachXrplTx = (c: Ctx, ask: (chain: string) => Promise<Outcome>) => each(c, "the wallet does not offer xrpl_signTransaction", (f) => (f.family === "xrpl" ? [["xrpl_signTransaction", () => ask(f.chain)]] : []));
/** For a rule about the window itself, whatever is asked in it: one family is enough. */
const connectOnce = (c: Ctx) => offered(c).find((f) => offers(c, f.connect));

async function expectError(c: Ctx, id: string, method: string, params: unknown, code: WireErrorCode): Promise<Outcome> {
  const { ready, res } = await c.s.ask(id, method, params);
  if (!ready) return NEVER_READY;
  return errCode(res) === code ? ["pass", `${code} (${WIRE_ERRORS[code]})`] : ["fail", `expected ${code}, got ${errCode(res)}`];
}
const alive = async (s: Session): Promise<boolean> => {
  await s.send(request("alive", "byow_info"));
  return !!(await s.wait({ id: "alive" }, 2500));
};

interface Check {
  id: string;
  run(c: Ctx): Promise<Outcome>;
}

const CHECKS: Check[] = [
  // --- L0 -----------------------------------------------------------------------------------------
  {
    id: "L0.ready",
    async run(c) {
      if (!(await c.s.open())) {
        c.state.blocked = "the wallet never said byow_ready, so there is nothing to test";
        return ["fail", "no byow_ready within 15 s. The page loaded, so it may not be a BYOW wallet, or its script failed"];
      }
      const m = await c.s.wait({ ready: true }, 100);
      if (parseMessage(m?.data).kind !== "ready") return ["fail", "byow_ready is malformed, so a site would not hear it: { jsonrpc, method, params: { versions } }"];
      const versions = m?.data.params?.versions;
      if (!Array.isArray(versions) || !versions.includes("0.2")) return ["fail", `versions ${JSON.stringify(versions)} lacks 0.2`];
      const expected = c.s.walletUrl.origin;
      return m!.origin !== expected
        ? ["fail", `byow_ready came from ${m!.origin}, not ${expected}: a site refuses a wallet that redirects to another origin`]
        : ["pass", `from ${m!.origin}`];
    },
  },
  {
    id: "L0.info",
    async run(c) {
      const { ready, res } = await c.s.ask("i1", "byow_info");
      if (!ready) return NEVER_READY;
      if (errCode(res) !== "(ok)") return ["fail", `byow_info -> ${errCode(res)}`];
      c.state.rawInfo = res.result;
      let m: Manifest;
      try {
        m = parseManifest(res.result);
      } catch (e) {
        return ["fail", (e as Error).message];
      }
      if (!m.versions.includes("0.2")) return ["fail", "manifest.versions lacks 0.2"];
      if (!m.methods.includes("byow_info")) return ["fail", "manifest.methods lacks byow_info"];
      c.state.manifest = m;
      return ["pass", `"${m.name}", ${m.chains.length} chain${m.chains.length === 1 ? "" : "s"}, ${m.methods.length} method${m.methods.length === 1 ? "" : "s"}`];
    },
  },
  {
    id: "L0.connect-offered",
    async run(c) {
      const m = c.state.manifest;
      if (!m) return ["fail", "no valid manifest to read"];
      const families = m.methods.flatMap((x) => /^([a-z0-9]{3,8})_connect$/.exec(x)?.[1] ?? []);
      if (!families.length) return ["fail", `manifest.methods has no connect method (${FAMILIES.map((f) => f.connect).join(", ")}, ...)`];
      const chainless = families.find((f) => !chainIn(c, f));
      if (chainless) return ["fail", `offers ${chainless}_connect, and manifest.chains lists no ${chainless}: chain`];
      const mute = FAMILIES.find((f) => chainIn(c, f.family) && !families.includes(f.family));
      if (mute) return ["fail", `lists ${chainIn(c, mute.family)}, and manifest.methods has no ${mute.connect}`];
      const unknown = families.filter((f) => !FAMILIES.some((k) => k.family === f));
      return ["pass", m.chains.join(", ") + (unknown.length ? `. This checker does not know ${unknown.join(", ")} yet: nothing below is about it` : "")];
    },
  },
  { id: "L0.unknown-method", run: (c) => expectError(c, "u1", "byow_does_not_exist", {}, "unsupported_method") },
  { id: "L0.malformed-with-id", run: (c) => expectError(c, "m1", "has spaces!", {}, "bad_request") },
  {
    id: "L0.malformed-no-id",
    async run(c) {
      if (!(await c.s.open())) return NEVER_READY;
      await c.s.send({ jsonrpc: "2.0", method: "byow_info" });
      await new Promise((r) => setTimeout(r, 800));
      if (await c.s.strays()) return ["fail", "answered a request that had no id"];
      return (await alive(c.s)) ? ["pass", "ignored, then answered the next request"] : ["fail", "stopped responding"];
    },
  },
  {
    id: "L0.positional-params",
    run: (c) => expectError(c, "pp1", connectOnce(c)?.connect ?? "byow_info", [{ chain: connectOnce(c)?.chain ?? "xrpl:1", challenge: "conformanceCheck0" }], "bad_request"),
  },
  {
    id: "L0.oversize",
    async run(c) {
      if (!(await c.s.open())) return NEVER_READY;
      await c.s.send(request("big", "byow_info", { pad: "x".repeat(300_000) }));
      const r = await c.s.wait({ id: "big" }, 1500);
      if (errCode(r?.data) === "(ok)") return ["fail", "processed an oversize message"];
      return (await alive(c.s)) ? ["pass", r ? "refused it" : "dropped it, still responsive"] : ["fail", "stopped responding"];
    },
  },
  {
    id: "L0.ignores-non-byow",
    async run(c) {
      if (!(await c.s.open())) return NEVER_READY;
      const junk = [{ hello: "world" }, "text", null, 42, { jsonrpc: 2 }, { jsonrpc: "1.0", id: "j1", method: "byow_info" }, { byow: "0.1", type: "request", id: "j2", method: "byow_info" }];
      for (const j of junk) await c.s.send(j);
      await new Promise((r) => setTimeout(r, 600));
      return (await c.s.strays()) ? ["fail", "replied to junk"] : (await alive(c.s)) ? ["pass", "silent, still responsive"] : ["fail", "stopped responding"];
    },
  },

  // --- L1 -----------------------------------------------------------------------------------------
  {
    id: "L1.manifest-clean",
    async run(c) {
      const raw = c.state.rawInfo as { name?: unknown; description?: unknown } | undefined;
      if (typeof raw !== "object" || raw === null) return ["skip", "not run: byow_info gave no manifest to read (see L0.info)"];
      const bad = [raw.name, raw.description].filter((s) => typeof s === "string" && hasUnsafeText(s));
      return bad.length ? ["fail", "name or description contains control or bidi characters"] : ["pass", "name and description are clean"];
    },
  },
  {
    id: "L1.origin-lock",
    async run(c) {
      if (!(await c.s.open())) return NEVER_READY;
      await c.s.send(request("first", "byow_info"));
      if (!(await c.s.wait({ id: "first" }, 2500))) return ["fail", "did not answer the first request"];
      const f = connectOnce(c);
      const ask = f ? [request("intruder2", f.connect, { chain: f.chain })] : [];
      const got = await c.s.probeSecondOrigin([request("intruder", "byow_info", {}), ...ask]);
      const leaked = got.filter((g) => g.data?.jsonrpc === "2.0" && ("result" in g.data || "error" in g.data));
      if (leaked.length) return ["fail", `answered a request from a second origin (${leaked[0]!.origin})`];
      if (f) {
        // It may have stayed silent and still have put the stranger's request in front of the user, under the first site's name.
        await c.s.send(request("own", f.connect, { chain: f.chain }));
        if (errCode((await c.s.wait({ id: "own" }, 1200))?.data) === "busy") return ["fail", "took a request from a second origin: it is busy with one that the first never made"];
      }
      return ["pass", "the second origin got no response, and no attention"];
    },
  },
  {
    id: "L1.unsupported-chain-before-ui",
    run: (c) => eachConnect(c, (f) => expectError(c, "c1", f.connect, { chain: "bogus:99" }, "unsupported_chain")),
  },
  {
    id: "L1.bad-params-before-ui",
    run: (c) => eachConnect(c, (f) => expectError(c, "c2", f.connect, { chain: f.chain, challenge: "not a valid challenge!" }, "bad_params")),
  },
  {
    id: "L1.chain-outside-manifest",
    run: (c) => each(c, NOTHING_SIGNS, (f) => f.signs.map((s) => [s.method, () => expectError(c, "e1", s.method, { ...s.params(f.chain), chain: "bogus:99" }, "unsupported_chain")])),
  },
  {
    id: "L1.no-auto-approve",
    run: (c) =>
      eachConnect(c, async (f) => {
        const { ready, res } = await c.s.ask("a1", f.connect, { chain: f.chain, challenge: "conformanceCheck1" }, 2500);
        if (!ready) return NEVER_READY;
        // An error shares nothing: a wallet with no account yet has nothing else to say.
        return errCode(res) === "(ok)" ? ["fail", "answered without anyone approving: (ok)"] : ["pass", res ? `shared nothing (${errCode(res)})` : "still waiting after 2.5 s"];
      }),
  },
  {
    id: "L1.one-ui-request-per-document",
    async run(c) {
      const f = connectOnce(c);
      if (!f) return ["skip", c.state.manifest ? NO_CONNECT : "not run: no valid manifest (see L0.info)"];
      if (!(await c.s.open())) return NEVER_READY;
      const params = { chain: f.chain, challenge: "conformanceCheck2" };
      await c.s.send(request("b1", f.connect, params));
      await new Promise((r) => setTimeout(r, 300));
      await c.s.send(request("b2", f.connect, params));
      const r = await c.s.wait({ id: "b2" }, 2500);
      return errCode(r?.data) === "busy" ? ["pass", "the second request got busy"] : ["fail", `the second request got ${errCode(r?.data)}`];
    },
  },
  {
    id: "L1.no-auto-sign",
    run: (c) =>
      each(c, NOTHING_SIGNS, (f) =>
        f.signs.map((s) => [
          s.method,
          async () => {
            const { ready, res } = await c.s.ask("s1", s.method, s.params(f.chain), s.waitMs);
            if (!ready) return NEVER_READY;
            // An error (say, an unfunded account) is fine; a signature nobody approved is not.
            return errCode(res) === "(ok)" ? ["fail", "signed without anyone approving"] : ["pass", "nothing was signed"];
          },
        ]),
      ),
  },
  {
    id: "L1.signature-field-refused",
    run: (c) => eachXrplTx(c, (chain) => expectError(c, "x1", "xrpl_signTransaction", { chain, tx_json: { ...PAY, TxnSignature: "AB".repeat(64) } }, "bad_params")),
  },
  {
    id: "L1.sign-in-memo-refused",
    run: (c) =>
      eachXrplTx(c, (chain) => {
        const statement = JSON.stringify({ origin: "https://other-site.example", chain, challenge: "conformanceCheck3", iat: Math.floor(Date.now() / 1000) });
        const memo = { Memo: { MemoType: toHex("byow/sign-in"), MemoData: toHex(statement) } };
        return expectError(c, "x2", "xrpl_signTransaction", { chain, tx_json: { ...PAY, Memos: [memo] } }, "bad_params");
      }),
  },
  {
    id: "L1.other-network-refused",
    run: (c) =>
      eachXrplTx(c, async () => {
        // Each names one network and would be good on another, where the same key has the same address.
        const asks: [chain: string, field: Record<string, number>, code: WireErrorCode][] = [
          ["xrpl:0", { NetworkID: 21337 }, "bad_params"],
          ["xrpl:1", { NetworkID: 21337 }, "bad_params"],
          ["xrpl:1", { LastLedgerSequence: FAR_LEDGER }, "unsupported_tx"],
          ["xrpl:2", { NetworkID: 21337 }, "bad_params"],
          ["xrpl:2", { LastLedgerSequence: FAR_LEDGER }, "unsupported_tx"],
          ["xrpl:21337", { NetworkID: 21338 }, "bad_params"],
          ["xrpl:21338", { NetworkID: 21337 }, "bad_params"],
        ];
        const wrong: string[] = [];
        const right = new Set<string>();
        for (const [chain, field, code] of asks.filter(([chain]) => c.state.manifest!.chains.includes(chain))) {
          const r = await expectError(c, "x4", "xrpl_signTransaction", { chain, tx_json: { ...PAY, ...field } }, code);
          if (r === NEVER_READY) return r;
          if (r[0] === "pass") right.add(chain);
          else wrong.push(`${chain} with ${Object.entries(field).map((f) => f.join(" "))}: ${r[1]}`);
        }
        if (wrong.length) return ["fail", wrong.join("; ")];
        return right.size ? ["pass", [...right].join(", ")] : ["skip", "the wallet offers no XRP Ledger network this checker knows"];
      }),
  },
  {
    id: "L1.sign-in-text-refused",
    run: (c) =>
      each(c, "the wallet does not sign messages", (f) => f.foreignSignIns.map((s) => [s.method, () => expectError(c, "x3", s.method, s.params(f.chain), "bad_params")])),
  },

  // --- L2 -----------------------------------------------------------------------------------------
  {
    id: "L2.reject",
    async run(c) {
      const i = c.interactive;
      if (i.mode === "off") return ["skip", "pass --approve and --reject, or --manual, to run interactive checks"];
      const f = connectOnce(c);
      if (!f) return ["skip", c.state.manifest ? NO_CONNECT : "not run: no valid manifest (see L0.info)"];
      if (!(await c.s.open())) return NEVER_READY;
      await c.s.send(request("r1", f.connect, { chain: f.chain }));
      if (i.mode === "auto") {
        if (!(await c.s.clickInWallet(i.reject))) return noButton("--reject", i.reject);
      } else i.say("Reject the request in the wallet window (the point of this step is a refusal).");
      const r = await c.s.wait({ id: "r1" }, i.mode === "auto" ? 4000 : MANUAL_WAIT_MS);
      if (!r && i.mode === "manual") return ["fail", "no answer within 5 minutes"];
      return errCode(r?.data) === "user_rejected" ? ["pass", "answered user_rejected"] : ["fail", `got ${errCode(r?.data)}`];
    },
  },
  {
    id: "L2.approve-connect",
    async run(c) {
      const i = c.interactive;
      if (i.mode === "off") return ["skip", "pass --approve and --reject, or --manual, to run interactive checks"];
      return eachConnect(c, async (f) => {
        if (!(await c.s.open())) return NEVER_READY;
        const challenge = "conformance" + Math.random().toString(36).slice(2, 12);
        await c.s.send(request("p1", f.connect, { chain: f.chain, challenge }));
        if (i.mode === "auto") {
          if (!(await c.s.clickInWallet(i.approve))) return noButton("--approve", i.approve);
        } else i.say(`Approve the sign-in in the wallet window${offered(c).length > 1 ? ` (${f.chain})` : ""}.`);
        const r = (i.mode === "auto" ? await c.s.waitApproving(i.approve, { id: "p1" }, 6000) : await c.s.wait({ id: "p1" }, MANUAL_WAIT_MS))?.data;
        if (!r && i.mode === "manual") return ["fail", "no answer within 5 minutes"];
        if (errCode(r) !== "(ok)") return ["fail", `got ${errCode(r)}${i.mode === "manual" && errCode(r) === "user_rejected" ? " (the request was rejected or the window closed)" : ""}`];
        const v = await f.verify(r.result, { origin: c.s.topOrigin, chain: f.chain, challenge, ...(c.rpc === undefined ? {} : { rpc: c.rpc }) });
        if ("reason" in v) return ["fail", v.reason];
        c.state.accounts = { ...c.state.accounts, [f.family]: v.address };
        return ["pass", `the proof verifies for ${c.s.topOrigin}`];
      });
    },
  },
  {
    id: "L2.approve-sign",
    async run(c) {
      const i = c.interactive;
      if (i.mode === "off") return ["skip", "pass --approve and --reject, or --manual, to run interactive checks"];
      const would: string[] = [];
      const outcome = await each(c, c.state.accounts ? NOTHING_SIGNS : "not run: no account was proven (see L2.approve-connect)", (f) => {
        const account = c.state.accounts?.[f.family];
        return (account === undefined ? [] : f.harmless).map((h) => [
          h.method,
          async () => {
            if (!(await c.s.open())) return NEVER_READY;
            const params = h.params(f.chain, account!);
            await c.s.send(request("g1", h.method, params));
            if (i.mode === "auto") {
              if (!(await c.s.clickInWallet(i.approve))) return noButton("--approve", i.approve);
            } else i.say(`Approve the request in the wallet window (${h.method} on ${f.chain}). Signed, it can do nothing.`);
            const r = (i.mode === "auto" ? await c.s.waitApproving(i.approve, { id: "g1" }, 8000) : await c.s.wait({ id: "g1" }, MANUAL_WAIT_MS))?.data;
            if (errCode(r) === "unsupported_tx") return would.push(h.method), ["pass", "refused"]; // what a wallet signs is its own business
            if (errCode(r) !== "(ok)") return ["fail", `got ${errCode(r)} after it was approved`];
            try {
              await f.checking({ origin: c.s.topOrigin, ...(c.rpc === undefined ? {} : { rpc: c.rpc }) }).parseResult(h.method, r.result, params);
              return ["pass", "what came back is what was asked for, signed by the account that connected"];
            } catch (e) {
              return ["fail", (e as Error).message];
            }
          },
        ]);
      });
      return would.length && outcome[0] === "pass" ? ["pass", `${outcome[1]}. Not signed, by the wallet's own policy: ${would.join(", ")}`] : outcome;
    },
  },
];

/** Run the checks of these groups in order. A wallet that never spoke stops the run: the rest are reported as not run. */
export async function runChecks(c: Ctx, groups: readonly Group[], onStart: (id: string) => void = () => {}): Promise<Result[]> {
  const out: Result[] = [];
  for (const check of CHECKS) {
    if (!groups.includes(ruleFor(check.id).group)) continue;
    if (c.state.blocked && check.id !== "L0.ready") {
      out.push(result(check.id, "skip", `not run: ${c.state.blocked}`));
      continue;
    }
    onStart(check.id);
    let r: Outcome;
    try {
      r = await check.run(c);
    } catch (e) {
      r = ["fail", `harness error: ${(e as Error).message.split("\n")[0]}`];
    }
    out.push(result(check.id, r[0], r[1]));
  }
  return out;
}

export const CHECK_IDS: readonly string[] = CHECKS.map((x) => x.id);
