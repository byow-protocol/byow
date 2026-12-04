// The checks themselves. Each one is an id from rules.ts and a function that drives the wallet and says what it saw.
// A check may share the strict parsers in src/protocol.ts and the verifier, and never the site SDK: if it did,
// a bug in the SDK would pass its own check.
import { WIRE_ERRORS, hasUnsafeText, parseManifest, type Manifest, type WireErrorCode } from "../src/protocol.js";
import { verifySignIn } from "../src/xrpl/verify.js";
import { result, ruleFor, type Group, type Result, type Status } from "./rules.js";
import type { Session } from "./session.js";
import { request } from "./wire.js";

type Outcome = [Status, string];

/** What the checks learn along the way, shared by every session of one engine's run. */
export interface State {
  manifest?: Manifest;
  /** byow_info's raw result, kept so a manifest that fails to parse can still be read for hidden characters. */
  rawInfo?: unknown;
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
}

/** How long a person gets to act on a prompt: they may have to unlock the wallet first. */
export const MANUAL_WAIT_MS = 5 * 60_000;

const nameOf = new Map<number, string>(Object.entries(WIRE_ERRORS).map(([n, c]) => [c, n]));
/** Errors travel as integers. This reads the raw number, so a wallet that sends a string or an unknown code is named as such. */
const errCode = (res: any): string => {
  if (!res) return "(no response)";
  if (res.jsonrpc !== "2.0") return "(not JSON-RPC 2.0)";
  if ("error" in res) return typeof res.error?.code === "number" ? nameOf.get(res.error.code) ?? `unknown code ${res.error.code}` : `non-integer code ${JSON.stringify(res.error?.code)}`;
  return "result" in res ? "(ok)" : "(neither result nor error)";
};

const PAY = { TransactionType: "Payment", Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", Amount: "1000000" };
const toHex = (t: string) => Buffer.from(t, "utf8").toString("hex").toUpperCase();
const NEVER_READY: Outcome = ["fail", "the wallet never said ready"];

const offers = (c: Ctx, m: string) => !!c.state.manifest?.methods.includes(m);
const xrplChain = (c: Ctx) => c.state.manifest?.chains.find((x) => x.startsWith("xrpl:"));
/** Why a check that needs xrpl_connect (or signing) and an XRPL chain cannot run, or null when it can. */
const cannotRun = (c: Ctx, method: "xrpl_connect" | "xrpl_signTransaction"): Outcome | null => {
  if (!c.state.manifest) return ["skip", "not run: no valid manifest (see L0.info)"];
  if (!offers(c, method)) return ["skip", `the wallet does not offer ${method}`];
  if (!xrplChain(c)) return ["skip", "the wallet lists no XRPL chain"];
  return null;
};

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
      if (!offers(c, "xrpl_connect")) return ["fail", "xrpl_connect is missing from manifest.methods"];
      return m.chains.length ? ["pass", m.chains.join(", ")] : ["fail", "manifest.chains is empty"];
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
    run: (c) => expectError(c, "pp1", offers(c, "xrpl_connect") ? "xrpl_connect" : "byow_info", [{ chain: xrplChain(c) ?? "xrpl:1", challenge: "conformance-check-0" }], "bad_request"),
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
      const got = await c.s.probeSecondOrigin();
      const leaked = got.filter((g) => g.data?.jsonrpc === "2.0" && ("result" in g.data || "error" in g.data));
      return leaked.length ? ["fail", `answered a request from a second origin (${leaked[0]!.origin})`] : ["pass", "the second origin got no response"];
    },
  },
  {
    id: "L1.unsupported-chain-before-ui",
    run: async (c) => (cannotRun(c, "xrpl_connect")) ?? expectError(c, "c1", "xrpl_connect", { chain: "bogus:99" }, "unsupported_chain"),
  },
  {
    id: "L1.bad-params-before-ui",
    run: async (c) => (cannotRun(c, "xrpl_connect")) ?? expectError(c, "c2", "xrpl_connect", { chain: xrplChain(c), challenge: "not a valid challenge!" }, "bad_params"),
  },
  {
    id: "L1.chain-outside-manifest",
    run: async (c) => (cannotRun(c, "xrpl_signTransaction")) ?? expectError(c, "e1", "xrpl_signTransaction", { chain: "bogus:99", tx_json: PAY }, "unsupported_chain"),
  },
  {
    id: "L1.no-auto-approve",
    async run(c) {
      const skip = cannotRun(c, "xrpl_connect");
      if (skip) return skip;
      const { ready, res } = await c.s.ask("a1", "xrpl_connect", { chain: xrplChain(c), challenge: "conformance-check-1" }, 2500);
      if (!ready) return NEVER_READY;
      return res ? ["fail", `answered without anyone approving: ${errCode(res)}`] : ["pass", "still waiting after 2.5 s"];
    },
  },
  {
    id: "L1.one-ui-request-per-document",
    async run(c) {
      const skip = cannotRun(c, "xrpl_connect");
      if (skip) return skip;
      if (!(await c.s.open())) return NEVER_READY;
      const params = { chain: xrplChain(c), challenge: "conformance-check-2" };
      await c.s.send(request("b1", "xrpl_connect", params));
      await new Promise((r) => setTimeout(r, 300));
      await c.s.send(request("b2", "xrpl_connect", params));
      const r = await c.s.wait({ id: "b2" }, 2500);
      return errCode(r?.data) === "busy" ? ["pass", "the second request got busy"] : ["fail", `the second request got ${errCode(r?.data)}`];
    },
  },
  {
    id: "L1.no-auto-sign",
    async run(c) {
      const skip = cannotRun(c, "xrpl_signTransaction");
      if (skip) return skip;
      const { ready, res } = await c.s.ask("s1", "xrpl_signTransaction", { chain: xrplChain(c), tx_json: PAY }, 3000);
      if (!ready) return NEVER_READY;
      // An error (say, an unfunded account) is fine; a signature nobody approved is not.
      return errCode(res) === "(ok)" ? ["fail", "returned a signed transaction without anyone approving"] : ["pass", res ? `answered ${errCode(res)}` : "still waiting after 3 s"];
    },
  },
  {
    id: "L1.signature-field-refused",
    run: async (c) => (cannotRun(c, "xrpl_signTransaction")) ?? expectError(c, "x1", "xrpl_signTransaction", { chain: xrplChain(c), tx_json: { ...PAY, TxnSignature: "AB".repeat(64) } }, "bad_params"),
  },
  {
    id: "L1.sign-in-memo-refused",
    async run(c) {
      const skip = cannotRun(c, "xrpl_signTransaction");
      if (skip) return skip;
      const chain = xrplChain(c);
      const statement = JSON.stringify({ origin: "https://other-site.example", chain, challenge: "conformance-check-3", iat: Math.floor(Date.now() / 1000) });
      const memo = { Memo: { MemoType: toHex("byow/sign-in"), MemoData: toHex(statement) } };
      return expectError(c, "x2", "xrpl_signTransaction", { chain, tx_json: { ...PAY, Memos: [memo] } }, "bad_params");
    },
  },

  // --- L2 -----------------------------------------------------------------------------------------
  {
    id: "L2.reject",
    async run(c) {
      const i = c.interactive;
      if (i.mode === "off") return ["skip", "pass --approve and --reject, or --manual, to run interactive checks"];
      const skip = cannotRun(c, "xrpl_connect");
      if (skip) return skip;
      if (!(await c.s.open())) return NEVER_READY;
      await c.s.send(request("r1", "xrpl_connect", { chain: xrplChain(c) }));
      if (i.mode === "auto") {
        if (!(await c.s.clickInWallet(i.reject))) return ["fail", `could not find ${i.reject} in the wallet window`];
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
      const skip = cannotRun(c, "xrpl_connect");
      if (skip) return skip;
      const chain = xrplChain(c)!;
      if (!(await c.s.open())) return NEVER_READY;
      const challenge = "conformance-" + Math.random().toString(36).slice(2, 12);
      await c.s.send(request("p1", "xrpl_connect", { chain, challenge }));
      if (i.mode === "auto") {
        if (!(await c.s.clickInWallet(i.approve))) return ["fail", `could not find ${i.approve} in the wallet window`];
      } else i.say("Approve the sign-in in the wallet window.");
      const r = (await c.s.wait({ id: "p1" }, i.mode === "auto" ? 6000 : MANUAL_WAIT_MS))?.data;
      if (!r && i.mode === "manual") return ["fail", "no answer within 5 minutes"];
      if (errCode(r) !== "(ok)") return ["fail", `got ${errCode(r)}${i.mode === "manual" && errCode(r) === "user_rejected" ? " (the request was rejected or the window closed)" : ""}`];
      const { address, publicKey, proof } = r.result ?? {};
      if (typeof address !== "string" || typeof publicKey !== "string") return ["fail", "the result has no address and publicKey"];
      if (typeof proof !== "string") return ["fail", "a challenge was sent but no proof came back"];
      const v = verifySignIn(proof, { origin: c.s.topOrigin, chain, challenge });
      if (!v.ok) return ["fail", `the proof does not verify for ${c.s.topOrigin}, this chain and challenge: ${v.reason}`];
      if (v.address !== address || v.publicKey !== publicKey.toUpperCase()) return ["fail", "the proof is for a different account or key than the result names"];
      return ["pass", `the proof verifies for ${c.s.topOrigin} (${address})`];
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
