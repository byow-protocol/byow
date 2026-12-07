<p align="center">
  <img src="assets/media/byow-drop.gif" width="360" alt="Bring your own wallet. Any site. Any wallet. Wallets of every colour drop, one after another, into a paper bag printed with byow">
</p>

<p align="center">
  <b>BYOW</b> is an open protocol for the XRP Ledger and Xahau. A site adds it once, and every wallet that
  speaks it just works, even one made last night. No wallet list, no registry, no API keys, no company in the middle.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/byow-protocol"><img alt="npm: byow-protocol" src="https://img.shields.io/npm/v/byow-protocol/next?label=byow-protocol&color=c4925a"></a>
  <a href="https://www.npmjs.com/package/byow-check"><img alt="npm: byow-check" src="https://img.shields.io/npm/v/byow-check/next?label=byow-check&color=c4925a"></a>
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-16181d"></a>
  <a href="SPEC.md"><img alt="Spec: 0.2 draft" src="https://img.shields.io/badge/spec-0.2%20draft-ff48b0"></a>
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

**A site.** Add one button. Never name a wallet.

```bash
npm i byow-protocol@next
```

```ts
import { ByowWallet, prepareByow } from "byow-protocol";
import { xrplVerified } from "byow-protocol/verify";

prepareByow(); // at page load

// Inside the click: await nothing before request(), or the browser blocks the wallet's window.
button.onclick = () => {
  const wallet = new ByowWallet(input.value, { profiles: [xrplVerified()] }); // a URL, or a domain
  wallet.request("xrpl_connect", { chain: "xrpl:1", challenge: nonce }) // nonce: from your server
    .then((account) => login(account.proof, nonce));
};
```

**The site's server.** One check, and the address is proven:

```ts
import { verifySignIn } from "byow-protocol/verify";

const check = verifySignIn(proof, { origin: "https://your.site", chain: "xrpl:1", challenge: nonce });
if (check.ok) startSession(check.address); // else check.reason says why
```

**A wallet.** Write the signer and the approval screen; the kit does the protocol:

```ts
import { createWalletServer } from "byow-protocol/wallet";
import { xrplHandlers } from "byow-protocol/xrpl/wallet";

createWalletServer({
  info: { name: "My Wallet", chains: ["xrpl:1"] },
  ...xrplHandlers({ signer, network, review }), // your keys, your ledger client, your approval screen
}).start();
```

**Does it speak BYOW?** Run any wallet against the spec in a real browser:

```bash
npx byow-check@next https://your-wallet.example/
```

Building a wallet with an AI agent? Hand it **[docs/BUILD_A_WALLET.md](docs/BUILD_A_WALLET.md)**.

## How it works

A request is a small JSON-RPC object, and there are three ways to hand it to a wallet:

| Carrier | The wallet is | Status |
|---|---|---|
| **Window** | a website, opened in a popup | Built, and measured in Chromium, WebKit and Firefox |
| **Link** | an app, a script, an agent, or anything on another device (a QR, a deep link) | Built. Same device (a return URL): run in Chromium, WebKit and Firefox. Another device (a mailbox): tested in-process, not yet between two devices |
| **Page** | a browser extension, or an app showing the site in its own browser | Built and tested in-process. Not yet run in a real extension |

The site trusts nothing a wallet says until a signature or the ledger confirms it. A sign-in is a transaction
that can never apply, signed by the wallet's key; a payment is checked field by field against what the site
asked for before the site submits it.

**Status: 0.2 draft, a pre-release.** XRPL and Xahau (`xrpl:` chains); the EVM profile is a sketch. In 0.x
anything may break. Read **[SPEC.md](SPEC.md)** for the protocol; **[docs/ROADMAP.md](docs/ROADMAP.md)** says
what is left and what must be proven before anything freezes.

## The three sides, in full

**A site** (never names a wallet):

```ts
import { ByowWallet, prepareByow } from "byow-protocol";
import { xrplVerified } from "byow-protocol/verify";       // checks every answer in the page; `xrpl` from "byow-protocol/xrpl" parses only

prepareByow();                                    // at page load

button.onclick = () => {                          // synchronous: no await before request()
  const wallet = new ByowWallet(input.value, { profiles: [xrplVerified()] });   // a URL, or a bare domain
  wallet.request("xrpl_connect", { chain: "xrpl:1", challenge: nonce })         // nonce fetched BEFORE the click
    .then((account) => login(account.proof, nonce));   // wallet.lastInfo.origin is the identity; its name is only a claim
};

// later, in another click
wallet.request("xrpl_signTransaction", { chain: "xrpl:1", account, tx_json: { TransactionType: "Payment", Destination, Amount } });
```

The same `ByowWallet` works over the other carriers. Give it a carrier instead of a URL:

```ts
import { discoverWallets, mailboxCarrier, returnCarrier } from "byow-protocol";

const here = location.origin;
discoverWallets((w) => list.add(w.name, new ByowWallet(w.carrier, { profiles })));               // wallets in this browser
new ByowWallet(mailboxCarrier({ mailbox: `${here}/byow`, onLink: showQr }), { profiles });       // a wallet on another device
new ByowWallet(returnCarrier({ walletUrl, returnUrl: `${here}/return` }), { profiles });         // same device, no popup, no server
```

The site's server mounts the mailbox, and its return page calls `completeReturn()`:

```ts
import { nodeMailbox } from "byow-protocol/mailbox";
const mailbox = nodeMailbox();                      // four routes under /byow, holding sealed boxes it cannot read
http.createServer((req, res) => { if (mailbox(req, res)) return; /* ...the rest of the site */ });
```

**A wallet author** (writes the signer and the review screen, nothing else):

```ts
import { createWalletServer, answerLinkInPage } from "byow-protocol/wallet";
import { xrplHandlers } from "byow-protocol/xrpl/wallet";

const server = createWalletServer({
  info: { name: "My Wallet", chains: ["xrpl:1"] },
  ...xrplHandlers({ signer, network, review }),   // review shows who is asking and the decoded transaction
});
server.start();                                   // a site opened this page in a popup
void answerLinkInPage(server.core);               // or this page was opened with a request in its URL
```

**The site's server** (the whole obligation):

```ts
import { verifySignIn, keyMayActForAccount, checkSignedPayment } from "byow-protocol/verify";

verifySignIn(proof, { origin: MY_ORIGINS, chain, challenge });      // login: the origins and the nonce are yours, not the request's
keyMayActForAccount(address, publicKey, accountRoot);               // and, where it matters, one ledger lookup (null = not on the ledger)
checkSignedPayment(txBlob, { account, destination, amount, destinationTag });   // pay: then submit it and watch the ledger
```

## Xahau

Xahau, a fork of the XRP Ledger, is the same profile under its own chain ids: `xrpl:21337` (mainnet) and
`xrpl:21338` (testnet). Nothing in a request changes, the wallet fills `NetworkID`, and its review names the
coin (XAH). A site verifies a `Payment`, a `TrustSet` or a sign-in with no extra setup.

Xahau has transaction types the XRP Ledger does not (`ClaimReward`, `SetHook`, `Invoke`, `URITokenMint`,
`Remit`, ...) and reuses some type numbers for other things, so reading one needs Xahau's definitions. xrpl.js
takes none, and this package imports only from `xrpl`, so the verifier takes a **codec** you build:

```ts
import * as xahau from "xahau-binary-codec";                 // npm: Xahau's fork of the XRPL binary codec
import { xrplVerified, checkSignedTx } from "byow-protocol/verify";

const profile = xrplVerified({ codec: xahau });              // in the page
checkSignedTx(requested, txBlob, { account, codec: xahau }); // on a server (also checkSignedPayment, verifySignIn)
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
npx byow-check@next https://wallet.example/                    # levels 0 and 1: nobody needed
npx byow-check@next wallet.example                             # a bare domain means /.well-known/byow
npx byow-check@next http://localhost:5174/ --approve '#approve' --reject '#reject'
npx byow-check@next wallet.example --manual                    # level 2 with a person at the keyboard
```

The checker runs the wallet in a real browser against the raw protocol (it never uses the site SDK), and
reports each rule by a stable id (`L1.origin-lock`). For a failure it says why it matters, what to change, and
links to the section of [SPEC.md](SPEC.md) that says so. First it checks, without a browser, that the URL is
one a site may open, that it loads, and that it does not send `Cross-Origin-Opener-Policy: same-origin`, which
cuts the window the site talks through. So an unreachable wallet fails in a second, not in fifteen timeouts.

| Option | |
|---|---|
| `--approve <css> --reject <css>` | Level 2 by clicking the wallet's own buttons. |
| `--manual` | Level 2 by a person: a visible browser opens the wallet and the checker says what to click. For passkey and hardware wallets. Never relaxes a check. |
| `--browser chromium\|webkit\|firefox\|all` | Default chromium. `all` runs the three and summarises each. |
| `--format json` | One JSON document on stdout: stable keys, every result with its rule, reason, fix and link. |
| `--no-color` | Colour is only used on a terminal, and never when `NO_COLOR` is set. |

| Exit code | Meaning |
|---|---|
| 0 | Every check that ran passed. |
| 1 | A check failed, or the wallet page sends `COOP: same-origin`. |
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
  cross-device QR login. Sign-in through a popup or an extension resists it. The SDK reports which carrier
  answered.
- Firefox: a hostile wallet URL opened in a popup can still redirect the site's tab (`opener.top`). The SDK
  reports `isolation: "top-reachable"`. The link carrier through a return URL has no opener and avoids it
  (measured in all three engines).
- Not measured: real Safari, mobile browsers, in-app browsers, a real extension, a real hardware wallet.
- EVM is a sketch. Nothing here signs an EVM transaction yet.
## What is here

| Path | What |
|---|---|
| `SPEC.md` | The protocol. Marks what is built, measured, or only sketched. |
| `src/protocol.ts`, `src/link.ts` | The wire, shared by both sides: JSON-RPC messages, errors, the manifest; links and sealing. Zero dependencies. |
| `src/site/` | Site SDK: one wallet handle over the three carriers. Zero dependencies. |
| `src/wallet/` | Wallet kit: one core, and a thin wrapper per carrier. Zero dependencies. |
| `src/xrpl/` | The XRPL profile, wallet handlers, a reference signer and network (xrpl.js), the verifier. |
| `src/mailbox.ts` | A reference mailbox for links between two devices: four routes, no dependencies. |
| `check/` | `byow-check`, its own npm package: runs any wallet against the spec in a real browser. |
| `examples/toy-wallet` | A complete wallet in one small file. |
| `examples/demo-dapp` | A site that has never heard of any wallet: nonce, proof check, invoice check. |
| `examples/naive-wallet` | A first-draft wallet that `byow-check` correctly fails. Negative example. |
| `experiments/opener` | The browser measurements behind SPEC 7.2 and Appendix A. |
| `docs/BUILD_A_WALLET.md` | What to hand an AI agent to build a wallet safely. |
| `docs/ROADMAP.md` | What changed from 0.1, what is left, and what must be proven first. |
| `assets/` | The logo and which file to use where, the brand's fonts, and the loops in this README. `scripts/build-logo.mjs` draws the logo. |

## Run it from source

```bash
npm install
npm test                  # unit and in-process integration tests
npm run e2e               # real Chromium, WebKit and Firefox across real origins (needs: npx playwright install webkit firefox)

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
