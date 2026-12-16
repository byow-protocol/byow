// The XRP Ledger over JSON-RPC, for a server with three things to ask it: who may sign for an account, to take a transaction, and what
// became of one. Zero dependencies. A server that already holds an xrpl.js Client can answer all of them with that instead.

import type { AccountRoot } from "./verify.js";

/** One server's URL, or one per chain id. */
export type LedgerSource = string | Readonly<Record<string, string>>;

/** Public servers, and the default. A site that guards anything of value asks its own, or one it has an agreement with. */
export const PUBLIC_LEDGERS: Readonly<Record<string, string>> = {
  "xrpl:0": "https://xrplcluster.com/",
  "xrpl:1": "https://s.altnet.rippletest.net:51234/",
  "xrpl:2": "https://s.devnet.rippletest.net:51234/",
  "xrpl:21337": "https://xahau.network/",
  "xrpl:21338": "https://xahau-test.net/",
};

export interface Ledger {
  /** For `xrplVerified({ accountRoot })` and `keyMayActForAccount`. null only when a validated ledger has no such account. */
  accountRoot(address: string, chain: string): Promise<AccountRoot | null>;
  /** Hand over a signed transaction. `accepted` is whether the server took it, which is not whether it succeeds. */
  submit(txBlob: string, chain: string): Promise<{ accepted: boolean; engineResult: string }>;
  /** A transaction as the ledger has it, or null when this server does not know it. Both parts are hex. */
  transaction(hash: string, chain: string): Promise<{ blob: string; meta: string; validated: boolean; ledgerIndex: number } | null>;
  /** The newest validated ledger. */
  validatedIndex(chain: string): Promise<number>;
}

export function ledger(servers: LedgerSource = PUBLIC_LEDGERS): Ledger {
  const ask = async (chain: string, method: string, params: object): Promise<any> => {
    const url = typeof servers === "string" ? servers : servers[chain];
    if (!url) throw new TypeError(`no server for ${chain}`);
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method, params: [params] }), signal: AbortSignal.timeout(15_000) });
    const body = (await r.json().catch(() => null)) as { result?: { error?: string; error_message?: string } } | null;
    if (!body?.result) throw new Error(`the server did not answer (${r.status})`);
    return body.result;
  };
  const must = (result: any, what: string): any => {
    if (result.error) throw new Error(`the server could not say ${what}: ${String(result.error_message ?? result.error).slice(0, 200)}`);
    return result;
  };
  return {
    async accountRoot(address, chain) {
      const r = await ask(chain, "account_info", { account: address, ledger_index: "validated" });
      if (r.error === "actNotFound" && r.validated === true) return null;
      const { account_data, validated } = must(r, "who may sign for this account");
      if (validated !== true || account_data?.Account !== address) throw new Error("the server answered from a ledger that is not validated, or about another account");
      return account_data as AccountRoot;
    },
    async submit(txBlob, chain) {
      const r = must(await ask(chain, "submit", { tx_blob: txBlob }), "whether it took this");
      const engineResult = String(r.engine_result);
      // tefPAST_SEQ and tefALREADY are what the second submission of the same transaction gets.
      return { accepted: r.accepted === true || r.applied === true || /^(tes|ter)/.test(engineResult) || engineResult === "tefALREADY", engineResult };
    },
    async transaction(hash, chain) {
      const r = await ask(chain, "tx", { transaction: hash, binary: true });
      if (r.error === "txnNotFound") return null;
      must(r, "what became of this transaction");
      const [blob, meta] = [r.tx_blob ?? r.tx, r.meta_blob ?? r.meta];
      if (typeof blob !== "string") throw new Error("the server answered with something that is not a transaction");
      return { blob, meta: typeof meta === "string" ? meta : "", validated: r.validated === true, ledgerIndex: Number(r.ledger_index ?? 0) };
    },
    async validatedIndex(chain) {
      const r = must(await ask(chain, "ledger", { ledger_index: "validated" }), "which ledger is the newest");
      return Number(r.ledger_index);
    },
  };
}
