// The site's client code. Note what is NOT here: any mention of a particular wallet, or of what makes one chain different
// from another. The server says what to ask the wallet for, and checks what comes back.
//
// Two rules the code below follows because browsers force them:
//   1. window.open must run synchronously inside the click. So the nonce and the invoices are fetched
//      BEFORE the click, and the click handler does no awaiting before it calls connect()/request().
//   2. prepareByow() runs at page load. Browsers we measured don't need it (the iframe can be made inside the
//      click), but it is free and covers the ones we did not.

import { ByowError, ByowWallet, discoverWallets, prepareByow, rememberedWallets, resolveWallet, returnCarrier, walletFromLocation, type AnnouncedWallet, type WalletInfo } from "../../src/index.js";
import { bitcoin, BITCOIN_TESTNET4 } from "../../src/bitcoin/profile.js";
import { discoverInjectedWallets } from "../../src/evm/injected.js";
import { evm } from "../../src/evm/profile.js";
import { stellar } from "../../src/stellar/profile.js";
import { xrpl } from "../../src/xrpl/profile.js";

/** The chains this site works with, best first. The wallet's manifest decides which one is used, unless the user picks. */
const CHAINS = ["xrpl:1", "eip155:1449000", "stellar:testnet", BITCOIN_TESTNET4];
// Test knobs, used only by the e2e suite. A real site would hard-code its options.
const knobs = new URLSearchParams(location.search);
const sdkOptions = {
  profiles: [xrpl, evm, stellar, bitcoin], // these read answers; the server verifies them. xrplVerified() and its like do both in the page
  ...(knobs.get("isolate") === "0" ? { isolateOpener: false } : {}),
  ...(knobs.get("handshakeMs") ? { handshakeTimeoutMs: Number(knobs.get("handshakeMs")) } : {}),
  ...(knobs.get("requestMs") ? { requestTimeoutMs: Number(knobs.get("requestMs")) } : {}),
};
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const remembered = rememberedWallets();

prepareByow();

let challenge: string | null = null;

const setState = (s: string) => ($("status").dataset.state = s);
const fail = (e: unknown) => {
  const msg = e instanceof ByowError ? `${e.code}: ${e.message}` : String(e);
  $("error").textContent = msg;
  $("error").hidden = false;
  setState("error");
};
const post = async (path: string, body: unknown = {}) => (await fetch(path, { method: "POST", body: JSON.stringify(body) })) as Response;

async function loadChallenge() {
  challenge = ((await (await post("/api/challenge")).json()) as { challenge: string }).challenge;
  $<HTMLButtonElement>("connect").disabled = false;
}

function renderRemembered() {
  $("remembered").replaceChildren(
    ...remembered.list().map((w) => {
      const o = document.createElement("option");
      o.value = w.url;
      o.label = `${w.name} (${w.origin})`;
      return o;
    }),
  );
}

/** Sign in with any wallet, however it was found. Runs inside a click, and awaits nothing before connect(). */
function signIn(wallet: ByowWallet, shownAs: string, done: (info: WalletInfo) => void = () => {}) {
  const nonce = challenge;
  if (!nonce) return;
  challenge = null;
  $<HTMLButtonElement>("connect").disabled = true;
  $("error").hidden = true;
  setState("connecting");
  const picked = $<HTMLSelectElement>("chain").value;
  wallet
    .connect({ chains: picked ? [picked] : CHAINS, challenge: nonce })
    .then(async (account) => {
      // The server verifies the proof against its own origin and the nonce it issued; the address is a claim until then.
      const r = await post("/api/login", { account, challenge: nonce });
      if (!r.ok) throw new Error("the site could not verify the wallet's proof");
      const me = (await r.json()) as { chain: string; address: string };
      const info = wallet.lastInfo as WalletInfo;
      $("status").dataset.isolation = info.isolation ?? "none";
      $("status").dataset.carrier = info.carrier;
      $("status").dataset.chain = me.chain;
      done(info);
      // The origin is the wallet's identity. The name is only a claim, rendered smaller and labelled so.
      // By link, and for a wallet in this browser, nothing stamped an origin: say what is known instead.
      $("origin-label").textContent = info.origin ? "Connected wallet (browser-verified origin)" : info.carrier === "page" ? "Wallet in this browser" : "Wallet opened by link (not verified by the browser)";
      $("origin").textContent = info.origin ?? shownAs;
      $("claimed").textContent = info.manifest?.name ?? "nothing: a link has no handshake";
      const icon = $<HTMLImageElement>("icon");
      if (info.manifest?.icon) (icon.src = info.manifest.icon), (icon.hidden = false);
      $("me").textContent = me.address;
      $("on").textContent = me.chain;
      $("session").hidden = false;
      await renderInvoices(wallet);
      setState("connected");
    })
    .catch(fail)
    .finally(() => void loadChallenge());
}

$<HTMLButtonElement>("connect").onclick = () => {
  const typed = $<HTMLInputElement>("wallet-url").value;
  try {
    const url = resolveWallet(typed);
    // Two ways to reach the same wallet. A popup lets the browser stamp both origins. A link has no popup and no
    // opener (it works where popups do not, and a hostile wallet page gets no handle on this tab); the wallet
    // comes back to /return, which hands its answer to this tab.
    const wallet = $<HTMLInputElement>("by-link").checked ? new ByowWallet(returnCarrier({ walletUrl: url.href, returnUrl: `${location.origin}/return` }), sdkOptions) : new ByowWallet(typed, sdkOptions);
    signIn(wallet, url.origin, (info) => {
      remembered.remember(typed, info.manifest?.name ?? "");
      renderRemembered();
    });
  } catch (e) {
    fail(e);
  }
};

/** Wallets already in this browser: ones that speak BYOW, and the EVM extensions people have today. */
function offer(w: AnnouncedWallet) {
  const b = document.createElement("button");
  b.className = "ghost";
  b.textContent = w.name;
  b.onclick = () => signIn(new ByowWallet(w.carrier, sdkOptions), w.name);
  $("here").append(b);
  $("here-label").hidden = false;
}
discoverWallets(offer);
discoverInjectedWallets(offer);

async function renderInvoices(wallet: ByowWallet) {
  const invoices = (await (await post("/api/invoices")).json()) as { id: string; label: string; method: string; params: Record<string, unknown> }[];
  $("pay").replaceChildren(
    ...invoices.map((inv) => {
      const b = document.createElement("button");
      b.textContent = `Pay ${inv.label}`;
      b.id = `pay-${inv.label.split(" ")[1]!.toLowerCase()}`;
      b.className = "ghost";
      // Sync in the click: no await before request().
      b.onclick = () => {
        $("result").textContent = "";
        wallet
          .request(inv.method, inv.params)
          .then(async (result) => {
            const r = await post("/api/pay", { invoiceId: inv.id, result });
            $("result").textContent = JSON.stringify(await r.json());
            $("result").dataset.ok = String(r.ok);
          })
          .catch(fail);
      };
      return b;
    }),
  );
}

if (knobs.get("carrier") === "return") $<HTMLInputElement>("by-link").checked = true;
if (knobs.get("chain")) $<HTMLSelectElement>("chain").value = knobs.get("chain")!;
const prefill = walletFromLocation(location.search);
if (prefill) $<HTMLInputElement>("wallet-url").value = prefill; // prefill only, never auto-open
renderRemembered();
void loadChallenge();
