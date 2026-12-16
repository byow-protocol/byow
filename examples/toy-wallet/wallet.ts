// A complete BYOW wallet in one file, on four kinds of chain: the part a vibe coder actually writes.
// Keys, networks, one review screen, done. Origin lock, handshake, validation, refusals, encoding and error hygiene all come
// from the kit. Everything shown to the user is set with textContent, never innerHTML.

import { BITCOIN_TESTNET4 } from "../../src/bitcoin/profile.js";
import { esploraNetwork, keySigner as bitcoinSigner } from "../../src/bitcoin/signer.js";
import { bitcoinHandlers } from "../../src/bitcoin/wallet.js";
import { keySigner as evmSigner, rpcNetwork } from "../../src/evm/signer.js";
import { evmHandlers } from "../../src/evm/wallet.js";
import { encodeSeed, horizon, seedSigner as stellarSigner } from "../../src/stellar/signer.js";
import { stellarHandlers } from "../../src/stellar/wallet.js";
import { answerLinkInPage, combine, createWalletServer, type Asking, type Review, type Row } from "../../src/wallet/index.js";
import { seedSigner as xrplSigner, xrplJsNetwork } from "../../src/xrpl/signer.js";
import { checkSignedTx } from "../../src/xrpl/verify.js";
import { xrplHandlers } from "../../src/xrpl/wallet.js";
import { Wallet } from "xrpl";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// TOY key storage: one secret, used as the key of every chain, and all of them test networks. A real wallet picks a real story
// (passkey-derived, hardware, enclave), gives each family a key of its own, and never uses a real network's key on a test one.
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
let secret = localStorage.getItem("toy-wallet-secret");
if (!secret) localStorage.setItem("toy-wallet-secret", (secret = hex(crypto.getRandomValues(new Uint8Array(32)))));
const bytes = Uint8Array.from(secret.match(/../g)!, (h) => parseInt(h, 16));

const signers = {
  xrpl: xrplSigner(Wallet.fromEntropy(bytes.slice(0, 16)).seed!, ["xrpl:1"]),
  evm: evmSigner("0x" + secret, ["eip155:1449000", "eip155:114"]),
  stellar: stellarSigner(encodeSeed(bytes), ["stellar:testnet"]),
  bitcoin: bitcoinSigner(secret, [BITCOIN_TESTNET4]),
};
const chains = Object.values(signers).flatMap((s) => s.chains);

// ?mock=1 swaps every network for a fixed one so tests run offline. A wallet that cannot submit hands the signed transaction back.
const mock = new URLSearchParams(location.search).get("mock") === "1";
const networks = mock
  ? {
      xrpl: { fill: async () => ({ Fee: "12", Sequence: 1, LastLedgerSequence: 4_000_100, ledgerIndex: 4_000_000 }) },
      evm: { fill: async () => ({ nonce: 0n, gas: 21_000n, maxFeePerGas: 1_400_000_000n, maxPriorityFeePerGas: 200_000_000n }) },
      stellar: {},
      bitcoin: { coins: async () => [{ txid: "aa".repeat(32), vout: 0, value: 100_000n }], feeRate: async () => 2, transaction: async () => "" },
    }
  : { xrpl: xrplJsNetwork(), evm: rpcNetwork(), stellar: { network: horizon() }, bitcoin: esploraNetwork() };

function show(section: "idle" | "ask" | "done") {
  for (const s of ["idle", "ask", "done"]) $(s).hidden = s !== section;
}

function done(text: string) {
  $("done-text").textContent = text;
  show("done");
}

function ask(who: Asking, title: string, rows: Row[]): Promise<boolean> {
  $("origin").textContent = who.origin ?? "Unknown site"; // shown verbatim and large; null means nothing vouches for the asker
  // By link the origin is only where the answer is sent, not a page the browser vouched for. Say so.
  $("asker").textContent = who.originProof === "browser" ? "Request from" : "Your answer will be sent to";
  $("title").textContent = title;
  $("rows").replaceChildren(
    ...rows.map((r) => {
      const [tr, k, v] = [document.createElement("tr"), document.createElement("td"), document.createElement("td")];
      k.textContent = r.label;
      v.textContent = r.value;
      if (r.warn) {
        const w = document.createElement("span");
        w.className = "warn";
        w.textContent = r.warn;
        v.append(w);
      }
      tr.append(k, v);
      return tr;
    }),
  );
  show("ask");
  return new Promise((resolve) => {
    $("approve").onclick = () => resolve(true);
    $("reject").onclick = () => resolve(false);
  });
}

// One screen for every chain: the kit has already turned the request into rows.
const review: Review = {
  connect: (v) =>
    ask(v, "Share your address", [
      { label: "Network", value: v.network },
      { label: "Address", value: v.address },
      { label: "Sign-in proof", value: v.challenge ? "Yes, bound to this site" : "No" },
    ]),
  sign: (v) =>
    ask(v, `Sign a ${v.what}`, [
      ...(v.askedAccount && v.askedAccount !== v.address ? [{ label: "Warning", value: "The site wants a different account", warn: `It asked for ${v.askedAccount}. Approving will fail.` }] : []),
      ...v.rows,
      ...(v.fee ? [{ label: "Network fee", value: v.fee }] : []),
      { label: "From", value: v.address },
      ...(v.submit === undefined ? [] : [{ label: "Then", value: v.submit ? "This wallet submits it" : "The site submits it" }]),
    ]),
};

const server = createWalletServer({
  info: { name: "Toy Wallet", chains },
  ...combine(
    xrplHandlers({ signer: signers.xrpl, network: networks.xrpl, review, check: checkSignedTx }),
    evmHandlers({ signer: signers.evm, network: networks.evm, review }),
    stellarHandlers({ signer: signers.stellar, ...networks.stellar, review }),
    bitcoinHandlers({ signer: signers.bitcoin, network: networks.bitcoin, review }),
  ),
  onStatus: (s) => s.phase === "done" && done(s.ok ? "Done. You can close this window." : "Declined or failed. You can close this window."),
});

void Promise.all(Object.values(signers).map((s) => s.getAccount(s.chains[0]!))).then((all) => ($("addr").textContent = all.map((a) => a.address).join("\n")));
server.start(); // a site opened this page in a popup
// Or this page was opened with the request in its own URL (no popup). Where there is a page to go back to, the kit goes there; after a
// request from another device there is none, so say that it is done.
answerLinkInPage(server.core).then(
  (answer) => answer && done("result" in (answer.response ?? {}) ? "Done. You can close this page." : "Declined or failed. You can close this page."),
  (e: Error) => done(e.message),
);
