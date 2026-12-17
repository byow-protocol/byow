# BYOW: Bring Your Own Wallet

> Inherits from ~/Projects/CLAUDE.md

A protocol that lets any website work with any wallet, on the XRP Ledger, every EVM chain, Stellar and Bitcoin. The site integrates once, and a wallet nobody
has heard of, written yesterday, works: no registry, no per-wallet code, no API keys. The site trusts
nothing a wallet says until a signature or the ledger confirms it.

## Status

**0.2. Public on GitHub at `byow-protocol/byow`, in its own org (2026-11-12). On npm since 2026-12-06 as two packages: `byow-protocol` (the SDK; npm refused `byow` as too close to existing names) and `byow-check` (`check/`).**

- **0.1** was a prototype built in one session on 2026-10-02: the popup case only, spun out of a wallet
  project's connect layer.
- **0.2** is the redesign of 2026-11-11. **The design of record is that day's conversation, not the 0.1
  code**; where they disagreed, 0.2 follows the conversation (`docs/ROADMAP.md` §1-2).
- **Built:** one JSON-RPC request format over three carriers (window, link, page); four chain families behind one
  `connect()` and one `verifyAccount()`: the XRP Ledger (and Xahau, through an injected codec), EVM (`eip155:<any>`, so
  the XRPL EVM and Flare are only numbers), Stellar and Bitcoin, the last three since 2026-12-16; the site SDK, the wallet
  kit, a verifier per family, an EIP-1193 provider and an EIP-6963 bridge, a reference mailbox, `byow-check`, a toy wallet
  and a demo site. Installable as two packages: `byow-protocol` (the SDK; its only runtime dependencies are
  `@noble/curves` and `@noble/hashes`) and `byow-check` (in `check/`).
- **Proven on real chains** (2026-12-16, `experiments/chains/RESULTS.md`): the XRP Ledger, XRPL EVM and Stellar testnets, Bitcoin Core on
  regtest, and smart-account sign-in by read-only calls on nine EVM chains. No payment on any mainnet.
- **Proven in real browsers** (Chromium, WebKit, Firefox): the window carrier, and the link carrier through
  a return URL. The link carrier through a mailbox and the page carrier are tested in-process only: nothing
  has travelled between two devices or run in a real extension.
- **Sketched only:** `inbox`, a site endpoint for agents, the xrpl-connect bridge, multi-signing (SPEC 18).
- **First production wallet:** a passkey web wallet has spoken BYOW since 2026-11-12, and passes
  `byow-check`'s 19 no-human checks of that time on all three engines. What it showed is in `docs/ROADMAP.md` §4a.
- **Health (2026-12-17, `0.2.3`):** 930 unit tests; 96 browser tests on three engines, 1 skipped (Firefox cannot isolate the
  opener); the toy wallet passes every check in four families on all three, and the naive one fails. EVM has had a correctness review
  and nobody has tried to break it; nobody outside the project has audited anything.

## Read before doing anything

| Doc | Purpose |
|---|---|
| `SPEC.md` | **Start here.** The protocol. Every claim is marked [built], [measured] or [sketch]. |
| `docs/ROADMAP.md` | Why 0.2 replaced 0.1, what is left in order, what must be proven first, Shane's open decisions. |
| `docs/BUILD_A_WALLET.md` | What to hand a coding agent so it builds a wallet that passes the checker. |
| `experiments/opener/RESULTS.md` | The browser measurements behind SPEC 7.2 and Appendix A. |

## Commands

```bash
npm run typecheck
npm test               # unit and in-process integration, a few seconds
npm run e2e            # real Chromium, WebKit and Firefox across real origins. About 10 minutes: run it in the background.
                       # Needs: npx playwright install. One file: npx vitest run --config vitest.e2e.config.ts test/e2e/evm.e2e.ts
node experiments/chains/run.mjs evm|smart-accounts|stellar|bitcoin   # the kit against real test networks
npm run build          # cleans, then tsc to dist/ (package.json's exports); npm pack runs it
npm run build:check    # bundles the checker (with xrpl.js) into check/dist/run.mjs; needs this repo's dev dependencies
npm run check -- <wallet url> --approve <css> --reject <css>    # builds and runs byow-check (also --manual, --browser all, --format json)
node scripts/build-examples.mjs                                  # bundles the toy wallet and demo site
node scripts/build-logo.mjs                                      # redraws the logo into assets/
```

## Rules

**The protocol**
- **Verify, never believe.** Every claim a wallet makes is checked by a signature or by the ledger.
  A change that lets a site take a wallet's word for an address, a hash or a payment removes the one
  property that makes strangers' wallets safe to accept: a lying wallet can only hurt its own user.
- **A wallet's policy is not the protocol** (Shane, 2026-11-11: a wallet conforms to BYOW, never
  the reverse). The protocol says a wallet fills only what is absent, never alters what a site sent, and may
  refuse. WHAT it refuses lives in the kit's defaults (`describeTx`), not in a profile's validation and
  not in the site SDK. 0.1 got this wrong by refusing site-set `Flags` at the protocol level.
- **Identity is what the carrier can prove, and no more.** A browser-stamped origin on window and page;
  on a link, only where the answer is delivered. Names and icons are claims.
- **One core on each side, three thin carriers.** Anything a wallet must get right regardless of how the
  request arrived belongs in `src/wallet/core.ts`; anything a site must check regardless belongs in
  `src/site/wallet.ts` and the profile. A carrier decides only who is asking and how the answer travels.
- **Complexity goes into the SDK and the kit, never into what a wallet author writes.** The toy wallet
  is about 120 lines for four families, with one review screen. A change that makes it longer needs a reason.
- **An account's own key proves it. Any other key, or a contract, is refused unless the chain is asked.** Fail closed, in every
  family. `0.2.0-draft.1` answered `ok` for any key and any account (fixed 2026-12-16): never let a check say `ok` and leave the
  rest to a field beside it.
- **Nothing that depends on the account is answered before the user has acted**, not even `internal` (SPEC 5). Problems go on the
  review screen first (`problemRow`).
- **A closed window is a no only because a wallet speaks first** (SPEC 7.7). Between the approval and the answer a wallet signs and then
  submits, and a site told "no" about a payment that is on its way asks again: the user pays twice. So a handler calls
  `ctx.signed(answer)` after signing and before anything that takes time, the window server says it at `pagehide`, and the site SDK takes
  that one message though it has no source, and waits for it. A new family has to do its part: `test/closing.test.ts` asks each.
- **No signature may mean something else.** A sign-in for another site is refused by every method that signs (on Bitcoin a message
  is a transaction, so PSBTs too). On Bitcoin and the XRP Ledger a signature does not name its network: test keys are kept
  apart, or what could fit the real network is refused (SPEC 5.3, 5.10). On the XRP Ledger only two fields decide that, the
  `NetworkID` and the last ledger. The rule must not touch a test network's own numbers: xrpl.js's `autofill` writes them.
- **A sign-in made over a link says so**, and a server takes one only for the addresses in `links` (SPEC 8.6). One link gets one
  answer, from one window, however often it arrives (SPEC 8.2).
- **What a wallet in the page is handed is a copy.** What its answer is checked against never leaves the SDK.
- **Bound before you decode.** xrpl.js's decoder takes seconds over a kilobyte or two of nesting: `src/xrpl/depth.ts` walks the bytes
  first. Anything a visitor can post needs the same question asked of it.
- **The sign-in text has no parser.** The verifier writes the text it expects and compares (`src/signin.ts`). Keep it so.
- **Core, site SDK and wallet kit import nothing from npm.** `@noble/*` is for EVM, Stellar and Bitcoin code only, `xrpl` and
  `@scure/btc-signer` are optional peers for their own family only. `test/packages.test.ts` holds this.
- **A new family is a profile, a verifier, handlers and an entry in `check/families.ts`.** The protocol's version does not change.
- **An optional feature must fall back to a core flow by itself** when the other side lacks it.
- **New behaviour is a new method name.** A method's params and result never change shape.
- **The SDK ships no list of wallets.** Whoever ships the default list is the gatekeeper.
- **No wallet is named, suggested or ranked, in code or in public text** (Shane, 2026-12-04: BYOW is its own protocol,
  wallet-agnostic, with no list and no gatekeeping; wallets use it, it serves none). No default wallet URL, no "works
  with" list, no wallet's name as a recommendation. An example domain is `wallet.example`, or `examples/toy-wallet`.
  A wallet's roadmap is not this repo's business.
- **In 0.x anything may break. At 1.0 the wire freezes:** message shapes, error codes, method names,
  the link grammar, the sign-in transaction. Settle names before then.

**Measured facts** (don't re-derive them; re-measure when engines change)
- A popup opened to an arbitrary URL can replace the site's tab in every engine. Opening it from a
  same-origin `about:blank` iframe contains that in Chromium and WebKit and not in Firefox (SPEC 7.2).
- Isolation changes who talks to whom. A wallet must accept its opener and the opener's ancestors,
  and the SDK must listen on both the iframe and the top window. Both were real bugs, and only e2e
  caught them.
- `window.open` must run synchronously inside the click, so nonces and invoices are fetched before the click.
  `Carrier.call` keeps that promise: nothing asynchronous happens before the window opens. Chromium and Firefox allow
  about 5 seconds after a click (measured), which is what lets viem, ethers and wagmi work through the provider; Safari is
  unmeasured.
- On a wallet's page every `Cross-Origin-Opener-Policy` but `unsafe-none` cuts it off from the site, `same-origin-allow-popups`
  included (measured, SPEC 7.6).
- A page that is being closed can still post to its opener, in all three engines and however it is closed. From `pagehide` on the message
  has no source in WebKit and Firefox, and the site can see the window closed up to 4 ms before it arrives
  (`experiments/opener/closing.mjs`). Unmeasured: a phone.
- A timer asked to wait more than 2^31-1 ms (about 24.8 days), `Infinity` included, fires at once, in all three engines and in Node.
  Every limit a site or a wallet sets goes through `src/timers.ts` first.
- Playwright closes a window the way a person does only with `close({ runBeforeUnload: true })`, and its WebKit then ignores it on a page
  that has no `beforeunload` listener. Plain `close()` tells the page nothing.
- Playwright hides popup blockers: Chromium's headless shell has none and the full browser has it turned off by a default
  flag. `test/e2e/evm.e2e.ts` turns it on and proves that it is on.
- A node answers a transaction it already has with an error, in words of its own. `sendRaw` asks for the transaction instead of
  reading the words.
- The sign-in transaction (empty AccountSet, `Sequence: 0`, `Fee: "0"`, `LastLedgerSequence: 1`) is
  refused by testnet on each lock alone (SPEC Appendix B). Unmeasured: mainnet, and any hardware wallet.
- Playwright's WebKit is not Safari. Real Safari, mobile browsers and in-app browsers are unmeasured.

**The checker**
- `check/` speaks the raw protocol. It may share the strict parsers in `src/protocol.ts` and the verifier,
  and it never imports the site SDK (`src/site/`, `src/index.ts`): if it did, an SDK bug would pass its
  own check.
- A rule runs once for every method the wallet offers, in every family (`check/families.ts`), and reports every failure.
- Never edit `byow-check` to make a wallet pass. Rule ids (`L1.origin-lock`) and the JSON keys are its public interface: reword a rule freely, rename one never.
- `examples/naive-wallet` must keep failing. It is the negative control.

**The spec**
- Keep the marks honest. A claim becomes [built] only with a test, and [measured] only with a run
  recorded in an appendix. "Tested in-process" is not "run in a browser"; say which.
- Each of the 12 `[review]` items has a regression test. Don't remove one without the other.

**Publishing**
- The repo is public on GitHub (`byow-protocol/byow`, Shane's go-ahead of 2026-11-12), so whatever is
  pushed is published. Shane said on 2026-12-04 that pushes to BYOW need no review from him. Releases after
  the first go through `.github/workflows/release.yml`: a pushed `vX.Y.Z` tag stages both packages, as `latest`, or as `next`
  when the version has a hyphen, and he approves them on npmjs.com with his passkey. Never from the `claspwallet` npm account.
- **A release costs Shane one passkey tap, two at most.** Approve both as one batch on
  `npmjs.com/settings/shaneonchain/staged-packages` (the steps are in `release.yml`'s header). Ask only when both say they are
  ready: npm refuses an approval while it is still checking the upload, and the tap is spent. From the command line every
  approval, `dist-tag` and `deprecate` costs a tap of its own, and a login before them.
- **Nothing waits on the approval page but the release.** A staged version that is passed over is rejected at once (one tap, as a
  batch), before the next one is staged: approved later it becomes `latest`, whatever its number. On 2026-12-17 the two `0.2.0`
  uploads, left there for a day, were approved by mistake seconds after `0.2.2`, and for an hour and a half `npm i` gave `0.2.0`. `0.2.3`
  is `0.2.2`'s code again, released to take `latest` back. Chrome has to be signed in to npm as `shaneonchain`: a release of another
  project from another account leaves it signed in as that one.
- **No `-draft` in a version** (Shane, 2026-12-16: it puts people off). A plain `0.2.1` says enough: in 0.x anything may change, and
  the README says so in words. On npm, `0.2.0-draft.1` is deprecated (its `verifySignIn` took any key for any account), and `next` still
  points at `draft.2`, which no document names any more. `0.2.0` is on npm by the mistake above, with the faults `0.2.1` and `0.2.2` fixed: nothing points at it.
- Commits carry no AI attribution: no `Co-Authored-By: Claude` or `Claude-Session` lines.

**The logo** (the bag chosen 2026-11-12; the label, the bag printed with the name, December 2026)
- `scripts/build-logo.mjs` draws every logo file in `assets/`. Change the script and rerun it; never edit an
  SVG or PNG by hand. Its header records the construction and what was tried and dropped.
- The brand: kraft bag, ink type, paper ground, and every wallet a different risograph ink. Gabarito and
  Figtree (`assets/fonts`, OFL). Never show, name or rank a real wallet (2026-12-04).

## Structure

| Path | Contents |
|---|---|
| `SPEC.md` | The protocol. |
| `src/protocol.ts` | The wire, shared by both sides: JSON-RPC parsing, error codes, text hygiene, the manifest, the `Profile` interface, and `Methods`, which profiles extend so that `request()` is typed. Zero dependencies. |
| `src/signin.ts` | The sign-in text EVM, Stellar and Bitcoin share (CAIP-122), its check, and `newChallenge`. |
| `src/link.ts` | Links (`byow:` grammar, format and parse) and sealing (AES-256-GCM). Shared, zero dependencies. |
| `src/site/` | Site SDK. `wallet.ts` is `ByowWallet`, the one handle over any carrier. `account.ts` is `verifyAccount`, the server's one check for every chain. `window.ts` (popup, opener isolation, origin pinning), `page.ts` (wallets announced in the browser), `link.ts` (mailbox and return-URL carriers), `discovery.ts` (typed, remembered, prefilled; the front door). |
| `src/wallet/` | Wallet kit. `core.ts` is the one core: validation, refusals before UI, one UI request at a time, error hygiene. `review.ts` (the one screen), `combine.ts` (several families in one wallet), `window.ts` (`createWalletServer`), `page.ts` (`announceWallet`), `link.ts` (`answerLink`). |
| `src/xrpl/` | The XRPL profile (`profile.ts`: params, results, the sign-in transaction, the kit's default signing policy), wallet handlers (`wallet.ts`), a reference signer and network on xrpl.js (`signer.ts`), the verifier (`verify.ts`: `verifySignIn`, `keyMayActFor`, `checkSignedTx`, `checkSignedPayment`, and the checking profile `xrplVerified`). |
| `src/evm/`, `src/stellar/`, `src/bitcoin/` | The other families, in the same four parts: `profile.ts`, `verify.ts`, `wallet.ts`, `signer.ts`, over their own encoders (`encoding.ts` and `typed-data.ts`, `strkey.ts` and `xdr.ts`, `address.ts`, `bip322.ts` and `psbt.ts`). EVM also has `provider.ts` (EIP-1193, for viem, ethers and wagmi), `injected.ts` (EIP-6963 extensions as BYOW wallets), `rpc.ts`, and `validator.ts`, compiled from `contracts/SignatureValidator.sol` by `scripts/build-validator.mjs`. |
| `src/mailbox.ts` | The reference mailbox: four routes over a map, plus a node:http adapter. |
| `check/` | `byow-check`: runs any wallet against the spec in a real browser, on its own raw-protocol harness. `rules.ts` (ids, reasons, fixes, SPEC anchors), `families.ts` (what to ask a wallet of each chain family, and how to judge it), `preflight.ts`, `checks.ts`, `session.ts` (browser and harness), `report.ts`, `args.ts`; `build.mjs` bundles it, with xrpl.js, into `check/dist/run.mjs`. It is its own npm package, `byow-check` (`check/package.json`, one command `cli.mjs`, one dependency `playwright-core`), so the SDK's tarball holds none of it. |
| `examples/` | `toy-wallet` (a whole wallet in one file), `demo-dapp` (a site that has never heard of any wallet), `naive-wallet` (fails the checker on purpose). |
| `experiments/opener/` | The scripts and results for the opener-isolation, opener-policy and popup-blocker measurements. |
| `experiments/chains/` | The kit against real test networks, and what came of it. |
| `assets/` | The logo (label, marks, wordmark, avatar, GitHub's social preview), drawn by `scripts/build-logo.mjs`; the brand's fonts; the README's loops (`media/`). |
| `test/` | Unit and in-process integration tests, and `e2e/` across three engines and real origins. |

## Neighbours

- **XRPLClaw** is the worked example site: one "pay with any wallet" button (SPEC Appendix C).
- **xrpl-connect** (XRPL Commons) is a library of hand-written wallet adapters, not a protocol. The
  plan is to accept its adapters as a bridge to wallets that won't adopt BYOW (`docs/ROADMAP.md` §4).
