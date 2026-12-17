<p align="center">
  <img src="assets/media/byow-drop.gif" width="360" alt="Bring your own wallet. Any site. Any wallet. Wallets of every colour drop, one after another, into a paper bag printed with byow">
</p>

<p align="center">
  <b>BYOW</b> is an open protocol for the XRP Ledger, every EVM chain (the XRPL EVM and Flare included), Stellar and
  Bitcoin. A site adds it once, and every wallet that speaks it just works, even one made last night. No wallet list, no
  registry, no API keys, no company in the middle.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/byow-protocol"><img alt="npm: byow-protocol" src="https://img.shields.io/npm/v/byow-protocol?label=byow-protocol&color=c4925a"></a>
  <a href="https://www.npmjs.com/package/byow-check"><img alt="npm: byow-check" src="https://img.shields.io/npm/v/byow-check?label=byow-check&color=c4925a"></a>
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-16181d"></a>
  <a href="SPEC.md"><img alt="Spec: 0.2" src="https://img.shields.io/badge/spec-0.2-ff48b0"></a>
</p>

## Why

Today an app works only with the wallets it picked. Yours isn't on the list, so you download another one. And
another. Meanwhile every app keeps a list that is never finished.

BYOW turns the wallet into a parameter instead of a dependency. You type your wallet's address (or pick one
your browser already knows), approve in your own wallet, and you're in. The site never had to hear of it.

| <img src="assets/media/byow-any-wallet.gif" width="250" alt="A sign-in box: someone types a wallet's address, the wallet's window asks, they approve, and they're connected"> | <img src="assets/media/byow-checked.gif" width="250" alt="Answers from wallets are checked: honest ones pass as Verified, a lying one is Refused"> | <img src="assets/media/byow-made-last-night.gif" width="250" alt="Someone asks for a wallet to be made; it is born overnight and works on three sites the next day"> |
|:---:|:---:|:---:|
| **Use any wallet.**<br>Type its address, approve, you're in. No list to get on. | **Checked, not trusted.**<br>The site checks every answer by signature or on the ledger, so a lying wallet only hurts its own user. | **Made last night. Works today.**<br>Wallets take an afternoon now. No form, no listing, no permission. |

**Building a site?** The case for BYOW in 28 seconds, sound on:

https://github.com/user-attachments/assets/48cfdb51-fb6d-409f-89e2-db2b2a6752fb

## Start in two minutes

```bash
npm i byow-protocol
npm i xrpl                  # only for the XRP Ledger and Xahau
npm i @scure/btc-signer     # only for Bitcoin. EVM chains and Stellar need nothing more
```

**A site.** One button, whatever the chain. Never name a wallet.

```ts
import { ByowWallet, prepareByow } from "byow-protocol";
import { evmVerified } from "byow-protocol/evm/verify";
import { xrplVerified } from "byow-protocol/xrpl/verify";

prepareByow(); // at page load
const profiles = [xrplVerified(), evmVerified()];
const chains = ["xrpl:0", "eip155:1440000"]; // what you work with, best first: the XRP Ledger, the XRPL EVM

// Inside the click: await nothing before connect(), or the browser may block the wallet's window.
button.onclick = () => {
  const wallet = new ByowWallet(input.value, { profiles }); // a URL, or a domain
  wallet.connect({ chains, challenge: nonce }) // nonce: from your server
    .then((account) => login(account, nonce)) // post both to your server
    .catch((e) => show(e.code, e.message)); // "user_rejected" is the only one that means no
};
```

**The site's server.** One check for every chain, and the address is proven:

```ts
import { newChallenge, verifyAccount } from "byow-protocol";
import { evmVerified } from "byow-protocol/evm/verify";
import { xrplVerified } from "byow-protocol/xrpl/verify";

const origin = "https://your.site"; // yours: never read it from the request
const profiles = [xrplVerified({ origin }), evmVerified({ origin, rpc: "https://rpc.xrplevm.org" })];

// GET a nonce: newChallenge(), kept until it is used once.
const check = await verifyAccount(account, { profiles, chains: ["xrpl:0", "eip155:1440000"], challenge: nonce });
if (check.ok) startSession(check.chain, check.address); // else check.reason says why
```

**A wallet.** Write the signer and one approval screen; the kit does the protocol, on every chain you give it:

```ts
import { combine, createWalletServer } from "byow-protocol/wallet";
import { evmHandlers } from "byow-protocol/evm/wallet";
import { xrplHandlers } from "byow-protocol/xrpl/wallet";

createWalletServer({
  info: { name: "My Wallet" },
  ...combine(
    xrplHandlers({ signer: xrplSigner, network: xrplNetwork, review }), // your keys and the chains they are for, your
    evmHandlers({ signer: evmSigner, network: evmNetwork, review }), //    connection to them, and the same approval screen
  ),
}).start();
```

**Does it speak BYOW?** Run any wallet against the spec in a real browser:

```bash
npx byow-check@latest https://your-wallet.example/
```

Building a wallet with an AI agent? Hand it **[docs/BUILD_A_WALLET.md](docs/BUILD_A_WALLET.md)**.

## Chains

| | Chain ids | Import | Signs in with | Also does |
|---|---|---|---|---|
| **XRP Ledger, Xahau** | `xrpl:0`, testnet `xrpl:1`; Xahau `xrpl:21337`, testnet `xrpl:21338` | `byow-protocol/xrpl` | a transaction that can never apply | any transaction |
| **EVM** | XRPL EVM `eip155:1440000`, testnet `eip155:1449000`; Flare `eip155:14`, testnet `eip155:114`; Ethereum `eip155:1`; any other `eip155:<id>` | `byow-protocol/evm` | Sign-In with Ethereum | transactions, messages, typed data, smart accounts |
| **Stellar** | `stellar:pubnet`, `stellar:testnet` | `byow-protocol/stellar` | a signed message (SEP-53) | any transaction, messages |
| **Bitcoin** | the constants `BITCOIN`, `BITCOIN_TESTNET4`, `BITCOIN_SIGNET` | `byow-protocol/bitcoin` | a signed message (BIP-322) | payments, PSBTs, messages |

Each has the same four parts: the profile itself, `/verify` (checking, for the page and the server), `/wallet` (the kit's
handlers) and `/signer` (signers that keep a key in memory, for demos and tests).

**Which profile in the page?** The server's check is the one that counts. The checking profiles (`evmVerified()` and the rest) also
catch a lying wallet in the page, before your code sees its answer. They cost something to download: about 30 KB gzipped for
EVM or Stellar, 60 for Bitcoin, and 190 for the XRP Ledger, which brings xrpl.js. The plain ones (`xrpl`, `evm`, `stellar`,
`bitcoin`, from the path without `/verify`) only read answers. The SDK by itself is 5.

EVM has two more parts:

**You already have an EVM app.** Any BYOW wallet as the provider your library already takes:

```ts
import { eip1193Provider } from "byow-protocol/evm/provider";

const wallet = new ByowWallet(input.value, { profiles: [evmVerified()] });
const provider = eip1193Provider(wallet, { chains: { "eip155:1440000": "https://rpc.xrplevm.org" } });

createWalletClient({ chain: viemChain, transport: custom(provider) }); // viem, with the chain as viem describes it
new BrowserProvider(provider); // ethers
injected({ target: { id: "byow", name: "Any wallet", provider } }); // a wagmi connector
```

**Your users already have an extension.** Offer the EVM wallets in this browser through the same button, with the same checks:

```ts
import { discoverInjectedWallets } from "byow-protocol/evm/injected";

discoverInjectedWallets((w) => list.add(w.name, new ByowWallet(w.carrier, { profiles }))); // at page load
```

## How it works

A request is a small JSON-RPC object, and there are three ways to hand it to a wallet:

| Carrier | The wallet is | Status |
|---|---|---|
| **Window** | a website, opened in a popup | Built, and measured in Chromium, WebKit and Firefox |
| **Link** | an app, a script, an agent, or anything on another device (a QR, a deep link) | Built. Same device (a return URL): run in Chromium, WebKit and Firefox. Another device (a mailbox): tested in-process, not yet between two devices |
| **Page** | a browser extension, or an app showing the site in its own browser | Built and tested in-process. Not yet run in a real extension |

The site trusts nothing a wallet says until a signature or the chain confirms it. A sign-in names your site, your nonce and
the chain, and the wallet writes the site's name itself, so nobody can collect one for use elsewhere. A payment is checked
field by field against what the site asked for, and then on the chain.

**Status: 0.2.** It works, and it is young: anything may still change before 1.0, and nobody outside the project has audited
it. Read **[SPEC.md](SPEC.md)** for the protocol; **[docs/ROADMAP.md](docs/ROADMAP.md)** says what is left and what must be
proven before anything freezes.

## The three sides, in full

**A site**, after connecting. Each chain is asked in its own words, and every method's params and result are typed:

```ts
// in another click; the invoice is fetched before it, and `address` is the one that signed in
wallet.request("xrpl_signTransaction", { chain: "xrpl:0", account: address, tx_json: { TransactionType: "Payment", Destination, Amount, DestinationTag } });
wallet.request("eth_sendTransaction", { chain: "eip155:1440000", account: address, tx: { to, value: 5n * 10n ** 18n } });
wallet.request("eth_sendTransaction", { chain: "eip155:14", account: address, tx: tokenTransfer(token, to, amount) });
wallet.request("stellar_signTransaction", { chain: "stellar:pubnet", account: address, xdr: buildPayment({ source: address, sequence, destination, amount: "12.5", memo }) });
wallet.request("bip122_sendTransfer", { chain: BITCOIN, account: address, recipients: [{ address: shop, amount: 20_000n }] });

wallet.close(); // when you have nothing more to ask: the window stays a little while in case you do
```

The same `ByowWallet` works over the other carriers. Give it a carrier instead of a URL:

```ts
import { discoverWallets, mailboxCarrier, returnCarrier } from "byow-protocol";

const here = location.origin;
discoverWallets((w) => list.add(w.name, new ByowWallet(w.carrier, { profiles })));               // wallets in this browser
new ByowWallet(mailboxCarrier({ mailbox: `${here}/byow`, onLink: showQr }), { profiles });       // a wallet on another device
new ByowWallet(returnCarrier({ walletUrl, returnUrl: `${here}/return` }), { profiles });         // same device, no popup, no server
```

A sign-in that came by link is as strong as any QR login and no stronger, so a server takes none unless it says where its own links
come back to: `xrplVerified({ origin, links: ["https://your.site/return", "https://your.site/byow"] })`, and the same on every
other checking profile.

The site's server mounts the mailbox, and its return page calls `completeReturn()`:

```ts
import { nodeMailbox } from "byow-protocol/mailbox";
const mailbox = nodeMailbox();                      // four routes under /byow, holding sealed boxes it cannot read
http.createServer((req, res) => { if (mailbox(req, res)) return; /* ...the rest of the site */ });
```

**The site's server** checks a payment against the invoice it kept, submits it, and then believes only the chain. The same three
steps on the XRP Ledger...

```ts
import { checkPayment, checkSignedPayment, ledger } from "byow-protocol/xrpl/verify";

const invoice = { account: address, destination, amount: "1000000", destinationTag }; // 1 XRP, from whoever signed in
const signed = checkSignedPayment(txBlob, invoice); // exactly this invoice, by this account: or signed.reason says why not
if (signed.ok) {
  await ledger().submit(txBlob, "xrpl:0"); // harmless if the wallet did it already
  const paid = await checkPayment(signed.hash, { ...invoice, chain: "xrpl:0", lastLedgerSequence: signed.lastLedgerSequence });
  if (paid.ok) deliver(); // else ask again in a few seconds while paid.pending
}
```

...and on an EVM chain:

```ts
import { checkPayment, checkSignedTx } from "byow-protocol/evm/verify";

const signed = checkSignedTx({ to, value }, raw, { chain, account: address }); // exactly the transaction you asked for
const paid = await checkPayment(hash, { chain, rpc, from: address, to, amount: value }); // or { token } for one. Use each hash once
```

`byow-protocol/stellar/verify` has `checkSignedPayment`, `checkPayment` and `horizon()`, and `byow-protocol/bitcoin/verify` has
`checkSignedTransfer` and `checkPayment`. They work the same way. All of them throw when the chain could not be asked. That is not a
no: keep the order open and ask again, because the money may already have moved.

Only an account's own key can sign it in, unless you say where to ask: `xrplVerified({ origin, accountRoot: ledger().accountRoot })`
for regular keys, `evmVerified({ origin, rpc })` for smart accounts, `stellarVerified({ origin, account: horizon().account })` for
other signers. Where an account guards something of value, always ask: a key can also have lost its right. The servers these use
by default are public ones; pass your own.

**When it goes wrong**, everything the SDK throws is a `ByowError` with a `code`: `user_rejected` (the person said no,
or closed the wallet before anything was signed),
`popup_blocked`, `timeout`, `unsupported_chain`, `invalid_response` (the wallet's answer did not check out), and the rest of
SPEC section 3. The message says what to do about it.

**A wallet author** writes a signer per chain and one review screen, nothing else. The same page also answers a link:

```ts
import { answerLinkInPage, createWalletServer, type Review } from "byow-protocol/wallet";

const server = createWalletServer({ info, ...combine(/* as above */) });
server.start();                                                        // a site opened this page in a popup
answerLinkInPage(server.core).then((answer) => answer && showDone()); // or this page was opened with a request in its URL

const review: Review = {
  connect: ({ origin, address, network }) => ask(`Share ${address} on ${network} with ${origin}?`),
  sign: ({ origin, what, rows, fee }) => ask(/* show the origin, then every row */), // the kit has put the request into words
};
```

`examples/toy-wallet` is the whole thing for four kinds of chain in one file of about 120 lines.

## Xahau

Xahau, a fork of the XRP Ledger, is the same profile under its own chain ids: `xrpl:21337` (mainnet) and
`xrpl:21338` (testnet). Nothing in a request changes, the wallet fills `NetworkID`, and its review names the
coin (XAH). A site verifies a `Payment`, a `TrustSet` or a sign-in with no extra setup.

Xahau has transaction types the XRP Ledger does not (`ClaimReward`, `SetHook`, `Invoke`, `URITokenMint`,
`Remit`, ...) and reuses some type numbers for other things, so reading one needs Xahau's definitions. xrpl.js
takes none, and this package imports only from `xrpl`, so the verifier takes a **codec** you build:

```ts
import * as xahau from "xahau-binary-codec";                 // npm: Xahau's fork of the XRPL binary codec
import { xrplVerified, checkSignedTx } from "byow-protocol/xrpl/verify";

const profile = xrplVerified({ codec: xahau });              // in the page
checkSignedTx(requested, txBlob, { account: address, codec: xahau }); // on a server (also checkSignedPayment, verifySignIn)
```

A codec is any `{ decode(hex), encode(json), encodeForSigning(json) }`. Two ways to get one, both checked
against each other on 2026-12-04 (the same bytes for a `ClaimReward` and a `URITokenBuy`):

- `xahau-binary-codec` (npm, Xahau's own, exports those three functions as they are). The `xahau` package
  (Xahau's fork of xrpl.js) exports them too.
- `ripple-binary-codec` with `XrplDefinitions` built from a Xahau server's `server_definitions` result
  (`wss://xahau.network`, `wss://xahau-test.net`): `const defs = new XrplDefinitions(result)`, then wrap
  `decode(hex, defs)`, `encode(json, defs)` and `encodeForSigning(json, defs)`.

A site that serves both ledgers can pass a function instead, `codec: (chain) => chain === "xrpl:21337" ? xahau : undefined`;
undefined means xrpl.js's. Without the right codec a Xahau-only blob fails verification, and the error says so.
The reference signer (`byow-protocol/xrpl/signer`) is built on xrpl.js, so it signs what xrpl.js can encode: a Xahau
`Payment` is fine, a `ClaimReward` needs a signer built on Xahau's library.

## Check a wallet

```bash
npx byow-check@latest https://wallet.example/                  # levels 0 and 1: nobody needed
npx byow-check@latest wallet.example                           # a bare domain means /.well-known/byow
npx byow-check@latest http://localhost:5174/ --approve '#approve' --reject '#reject'
npx byow-check@latest wallet.example --manual                  # level 2 with a person at the keyboard
```

The checker runs the wallet in a real browser against the raw protocol (it never uses the site SDK), on every
family of chains the wallet offers, and reports each rule by a stable id (`L1.origin-lock`). For a failure it says why it
matters, what to change, and links to the section of [SPEC.md](SPEC.md) that says so. First it checks, without a browser, that the URL is
one a site may open, that it loads, and that it sends no `Cross-Origin-Opener-Policy` but `unsafe-none`: any other
cuts the window the site talks through. So an unreachable wallet fails in a second, not in fifteen timeouts.

| Option | |
|---|---|
| `--approve <css> --reject <css>` | Level 2 by clicking the wallet's own buttons. If approving takes more than one, name them all (from 0.2.2): `--approve '#unlock, #approve'`. |
| `--manual` | Level 2 by a person: a visible browser opens the wallet and the checker says what to click. For passkey and hardware wallets. Never relaxes a check. |
| `--browser chromium\|webkit\|firefox\|all` | Default chromium. `all` runs the three and summarises each. |
| `--rpc <url>` | An EVM node, for the sign-in of a wallet whose account is a contract. |
| `--format json` | One JSON document on stdout: stable keys, every result with its rule, reason, fix and link. |
| `--no-color` | Colour is only used on a terminal, and never when `NO_COLOR` is set. |

| Exit code | Meaning |
|---|---|
| 0 | Every check that ran passed. |
| 1 | A check failed, or the wallet page sends a `Cross-Origin-Opener-Policy` that cuts it off. |
| 2 | Usage error. |
| 3 | The wallet URL was refused (not https, or has credentials) or could not be reached. |
| 4 | A browser is not installed. The message prints the exact install command. |
| 5 | The checker itself failed: a bug, please report it. |

When more than one applies, 1 wins, then 5, then 4. In the JSON report, a browser that was not installed (or
that fell over) shows as `missing` (or `crashed`) on its entry in `runs`.

The checker (`check/`, published as `byow-check`, so the SDK stays free of a browser driver) needs a browser. It uses Playwright's (`npx playwright-core install chromium`, the exact command is
printed when one is missing), and for Chromium it falls back to a Chrome or Edge already on the machine.

## What it does not do

- It does not make an unknown wallet safe to put money in. It makes the wallet unable to lie to the **site**,
  and it makes a wallet **built on the kit** safe by default. Key storage and the honesty of a hand-written
  approval screen stay the wallet author's problem. `byow-check` catches protocol mistakes, not those.
- **Sign-in over a link can be relayed.** A phishing page can show a real site's QR. That is true of every
  cross-device QR login. Sign-in through a popup or an extension resists it. The proof itself says when it came by
  link, and a server accepts those only if it has asked for them.
- Firefox: a hostile wallet URL opened in a popup can still redirect the site's tab (`opener.top`). The SDK
  reports `isolation: "top-reachable"`. The link carrier through a return URL has no opener and avoids it
  (measured in all three engines).
- Not measured: real Safari, mobile browsers, in-app browsers, a real extension, a real hardware wallet. Payments have run on
  test networks only (SPEC Appendix E).
- Sign-in with a Bitcoin multisig or a Stellar contract account: refused, not guessed at.
- Chains outside the four families. Adding one is a profile, not a new version (SPEC 5.5).

## What is here

| Path | What |
|---|---|
| `SPEC.md` | The protocol. Marks what is built, measured, or only sketched. |
| `src/protocol.ts`, `src/link.ts` | The wire, shared by both sides: JSON-RPC messages, errors, the manifest; links and sealing. Zero dependencies. |
| `src/site/` | Site SDK: one wallet handle over the three carriers. Zero dependencies. |
| `src/wallet/` | Wallet kit: one core, and a thin wrapper per carrier. Zero dependencies. |
| `src/signin.ts` | The sign-in text that EVM chains, Stellar and Bitcoin share. |
| `src/xrpl/`, `src/evm/`, `src/stellar/`, `src/bitcoin/` | One chain family each: the profile, the verifier, the wallet handlers, a reference signer and network. |
| `src/mailbox.ts` | A reference mailbox for links between two devices: four routes, no dependencies. |
| `check/` | `byow-check`, its own npm package: runs any wallet against the spec in a real browser. |
| `examples/toy-wallet` | A complete wallet in one small file. |
| `examples/demo-dapp` | A site that has never heard of any wallet: nonce, proof check, invoice check. |
| `examples/naive-wallet` | A first-draft wallet that `byow-check` correctly fails. Negative example. |
| `experiments/opener` | The browser measurements behind SPEC 7.2 and Appendix A. |
| `experiments/chains` | The runs on real chains behind SPEC Appendix E. |
| `docs/BUILD_A_WALLET.md` | What to hand an AI agent to build a wallet safely. |
| `docs/ROADMAP.md` | What changed from 0.1, what is left, and what must be proven first. |
| `assets/` | The logo and which file to use where, the brand's fonts, and the loops in this README. `scripts/build-logo.mjs` draws the logo. |

## Run it from source

```bash
npm install
npm test                  # unit and in-process integration tests
npm run e2e               # real Chromium, WebKit and Firefox across real origins, about ten minutes (needs: npx playwright install)

node scripts/build-examples.mjs
node examples/static-server.mjs examples/toy-wallet 5174 &
node examples/demo-dapp/dist/server.mjs 5173 &
open http://localhost:5173        # paste  http://localhost:5174/?mock=1  into "Wallet URL"

npm run check -- "http://localhost:5174/?mock=1" --approve '#approve' --reject '#reject'
```

## The logo

A paper bag with a wallet peeking out: bring your own. The bag is always kraft; the wallet is any colour,
yours. Every file, and which to use where, is in **[assets/](assets/README.md)**.

## Licence

MIT. Everything here is open source: the spec, both packages and the examples.
