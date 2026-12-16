// A site that has never heard of any wallet. This is ALL the server-side work BYOW asks of a webmaster: issue a nonce, check
// the account that comes back (verifyAccount, one call for every chain), and check each payment against your own invoice.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet } from "xrpl";
import { newChallenge, verifyAccount } from "../../src/index.js";
import { BITCOIN_TESTNET4 } from "../../src/bitcoin/profile.js";
import { bitcoinVerified, checkSignedTransfer } from "../../src/bitcoin/verify.js";
import { checkSignedTx, evmVerified } from "../../src/evm/verify.js";
import { buildPayment } from "../../src/stellar/profile.js";
import { checkSignedPayment as checkStellarPayment, stellarVerified } from "../../src/stellar/verify.js";
import { checkSignedPayment, xrplVerified } from "../../src/xrpl/verify.js";

const PORT = Number(process.argv[2] ?? process.env.PORT ?? 5173);
// The origin YOU serve. Never read it from the request: that is the whole point of origin binding.
const ORIGIN = process.env.PUBLIC_ORIGIN ?? `http://localhost:${PORT}`;
const CHAINS = ["xrpl:1", "eip155:1449000", "stellar:testnet", BITCOIN_TESTNET4]; // the chains this site serves; a proof must name one
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

/** What every check of a sign-in goes by. `links`: this site also takes sign-ins by link, and this is the page its own links come back to. */
const site = { origin: ORIGIN, links: [`${ORIGIN}/return`] };
/** One checking profile per kind of chain. With an rpc, smart accounts can sign in too. */
const profiles = [xrplVerified(site), evmVerified({ ...site, rpc: { "eip155:1449000": "https://rpc.testnet.xrplevm.org" } }), stellarVerified(site), bitcoinVerified(site)];

const platform = process.env.PLATFORM_ADDRESS ?? Wallet.generate().classicAddress;
const tokenIssuer = process.env.TOKEN_ISSUER ?? Wallet.generate().classicAddress;
const SHOP = { evm: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", stellar: "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ", bitcoin: "tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7" };
const RLUSD = "524C555344000000000000000000000000000000";
const SOURCE_TAG = 12345; // demo only; a real site uses its own registered tag

const challenges = new Map<string, number>(); // nonce -> expiry
interface Account {
  chain: string;
  address: string;
}
const sessions = new Map<string, Account>();

type Verdict = { ok: boolean; reason?: string; hash?: string; txid?: string };
interface Invoice {
  id: string;
  owner: string;
  label: string;
  /** What to ask the wallet for... */
  method: string;
  params: Record<string, unknown>;
  /** ...and whether what it signed is that. */
  check(result: any): Verdict;
  paid: boolean;
}
const invoices = new Map<string, Invoice>();

/** What this visitor can pay with, on the chain their wallet is on. */
function bill({ chain, address }: Account): Omit<Invoice, "id" | "owner" | "paid">[] {
  if (chain.startsWith("eip155:")) {
    const tx = { to: SHOP.evm, value: "0xde0b6b3a7640000" };
    return [{ label: "1 XRP", method: "eth_sendTransaction", params: { chain, account: address, tx }, check: (r) => checkSignedTx(tx, String(r.raw), { chain, account: address }) }];
  }
  if (chain.startsWith("stellar:")) {
    const invoice = { destination: SHOP.stellar, amount: "5", memo: crypto.randomBytes(6).toString("hex") };
    // A real site reads the account's sequence number from the ledger (horizon().account(...)) first.
    const xdr = buildPayment({ source: address, sequence: "1", ...invoice });
    return [{ label: "5 XLM", method: "stellar_signTransaction", params: { chain, account: address, xdr }, check: (r) => checkStellarPayment(String(r.xdr), { chain, account: address, ...invoice }) }];
  }
  if (chain.startsWith("bip122:")) {
    const recipients = [{ address: SHOP.bitcoin, amount: "20000" }]; // a real site gives every invoice an address of its own
    return [{ label: "0.0002 tBTC", method: "bip122_sendTransfer", params: { chain, account: address, recipients }, check: (r) => checkSignedTransfer(recipients, String(r.tx), { chain }) }];
  }
  return ([["1 XRP", "1000000"], ["5 RLUSD", { currency: RLUSD, issuer: tokenIssuer, value: "5" }]] as const).map(([label, Amount]) => {
    const tag = crypto.randomInt(1, 2 ** 31);
    const tx_json = { TransactionType: "Payment", Destination: platform, Amount, DestinationTag: tag, SourceTag: SOURCE_TAG };
    return { label, method: "xrpl_signTransaction", params: { chain, account: address, tx_json }, check: (r) => checkSignedPayment(String(r.tx_blob), { account: address, destination: platform, amount: Amount, destinationTag: tag, sourceTag: SOURCE_TAG, maxFeeDrops: 10_000n }) };
  });
}

const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
};
const readJson = (req: http.IncomingMessage): Promise<any> =>
  new Promise((resolve, reject) => {
    let n = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > 256 * 1024) reject(new Error("too large"));
      else chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString() || "{}")); } catch (e) { reject(e); }
    });
  });
const session = (req: http.IncomingMessage) => {
  const sid = /(?:^|; )sid=([a-f0-9]{32})/.exec(req.headers.cookie ?? "")?.[1];
  return sid ? sessions.get(sid) : undefined;
};

const headers = {
  // Required of integrators: same-origin would sever window.opener from every wallet popup.
  "cross-origin-opener-policy": "same-origin-allow-popups",
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
};

http
  .createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", ORIGIN);

      if (req.method === "POST" && url.pathname === "/api/challenge") {
        const nonce = newChallenge();
        challenges.set(nonce, Date.now() + 5 * 60_000);
        return json(res, 200, { challenge: nonce });
      }

      if (req.method === "POST" && url.pathname === "/api/login") {
        const { account, challenge } = (await readJson(req)) as { account: unknown; challenge: string };
        const expiry = challenges.get(challenge);
        challenges.delete(challenge); // single use, even on failure
        if (!expiry || expiry < Date.now()) return json(res, 401, { error: "unknown or expired challenge" });
        const check = await verifyAccount(account, { profiles, chains: CHAINS, challenge });
        if (!check.ok) return json(res, 401, { error: check.reason });
        const sid = crypto.randomBytes(16).toString("hex");
        const me = { chain: check.chain, address: check.address };
        sessions.set(sid, me);
        return json(res, 200, me, { "set-cookie": `sid=${sid}; HttpOnly; SameSite=Strict; Path=/` });
      }

      if (url.pathname.startsWith("/api/")) {
        const me = session(req);
        if (!me) return json(res, 401, { error: "not logged in" });

        if (req.method === "POST" && url.pathname === "/api/invoices") {
          const made = bill(me).map((b) => ({ ...b, id: crypto.randomBytes(6).toString("hex"), owner: me.address, paid: false }));
          for (const inv of made) invoices.set(inv.id, inv);
          return json(res, 200, made.map(({ id, label, method, params }) => ({ id, label, method, params })));
        }

        if (req.method === "POST" && url.pathname === "/api/pay") {
          const { invoiceId, result } = await readJson(req);
          const inv = invoices.get(invoiceId);
          if (!inv || inv.owner !== me.address || inv.paid) return json(res, 404, { error: "no such open invoice" });
          const check = inv.check(result ?? {});
          if (!check.ok) return json(res, 400, { error: check.reason });
          inv.paid = true;
          // A real site now submits the transaction itself and treats ONLY the ledger as truth.
          return json(res, 200, { ok: true, hash: check.hash ?? check.txid, submitted: false });
        }
        return json(res, 404, { error: "not found" });
      }

      // Explicit allowlist: this directory also holds the server's own source.
      const files: Record<string, [string, string]> = {
        "/": ["index.html", "text/html; charset=utf-8"],
        "/dist/app.js": ["dist/app.js", "text/javascript"],
        "/return": ["return.html", "text/html; charset=utf-8"],
        "/dist/return.js": ["dist/return.js", "text/javascript"],
      };
      const hit = files[url.pathname];
      if (!hit) return void res.writeHead(404, headers).end("not found");
      res.writeHead(200, { ...headers, "content-type": hit[1] });
      fs.createReadStream(path.resolve(root, hit[0])).pipe(res);
    } catch {
      json(res, 400, { error: "bad request" });
    }
  })
  .listen(PORT, "127.0.0.1", () => console.log(`demo site on ${ORIGIN} (platform ${platform})`));
