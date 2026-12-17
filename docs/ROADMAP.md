# BYOW: what changed in 0.2, and what is left

`SPEC.md` is the protocol. This file is the reasoning around it: why 0.2 replaced 0.1, what is still to
build, what has to be proven before anything freezes, and the decisions that are Shane's.

The design of record is the conversation of 2026-11-11, which started from the problem (any site, any
wallet) and not from the 0.1 prototype. Where the two disagreed, 0.2 follows the conversation.

## 1. Why 0.2 replaced 0.1

0.1 was spun out of one wallet's popup connect layer. It did the popup case carefully and measured an
attack nobody else had written down (a popup opened to an arbitrary URL can replace the site's tab). It also
had two limits a protocol cannot have.

**It reached only wallets that are websites.**

| Out of 0.1's reach | Why |
|---|---|
| A browser extension wallet | It has no https URL to open |
| A phone or desktop app, a script, an agent | There is no window to open |
| A phone wallet used from a desktop site | Two devices, no popup between them |
| Browsers with no popups (many in-app browsers) | `window.open` is missing or blocked |
| Firefox, safely | A popup can still steer the site's tab |

**Its XRPL profile carried one wallet's signing rules as protocol.** A request that set `Flags`,
`TicketSequence` or `Signers` was refused by the profile itself, on both sides. So a site could not ask for an
NFT sell offer (it needs `Flags: 1`), an `OfferCreate` with `tfSell`, a partial payment or a ticketed
transaction. Those rules are a sound policy for one wallet and the wrong law for everyone.

## 2. What 0.2 changed

| | 0.1 | 0.2 |
|---|---|---|
| Carriers | Popup only | Window, link and page: one wallet core and one site core, a thin wrapper each |
| Messages | Its own envelope, string error codes | JSON-RPC 2.0, which every developer and every coding agent already knows |
| Methods | `byow_connect`, `xrpl_signTransaction`, `xrpl_signAndSubmit` | `xrpl_connect`, `xrpl_signTransaction` with a `submit` flag |
| Transaction fields | The wallet owns `Fee`, `Flags`, `Sequence`...; a site that sets one is refused | The wallet fills only what is absent, never alters what was sent, and may refuse by its own policy |
| Sign-in proof | A signature over text | A signed transaction that can never apply, which every wallet can produce |
| Capabilities | Chains and methods | Also the transaction types the wallet signs |
| Finding a wallet | The exact URL | The exact URL, or a bare domain's front door (`/.well-known/byow`), or announced, or scanned |
| A wallet's answer | Believed for its hash and address | Checked field by field against what was asked |

Kept from 0.1 unchanged: opener isolation and its measurements, origin pinning, one UI request per popup
document, text hygiene, refuse-before-UI, error hygiene, the conformance checker's design, and the twelve
review findings with their regression tests.

## 3. Why these rules

Where connect standards get captured, and what closes each point here:

| Capture point | Elsewhere | Here |
|---|---|---|
| The relay | WalletConnect's relay requires a project ID | A link names its own mailbox; the site hosts it or picks one, and pays for its own traffic |
| The wallet list | xrpl-connect ships a fixed list of nine | The SDK ships none. A list is a file of URLs a site chooses |
| API keys | A wallet vendor's per-app key | None exist |
| The spec | Vendor extensions that sites come to depend on | A small core that freezes; new behaviour is a new method name |
| Attribution | Wallets and sites both want the `SourceTag` | The wallet adds only what the ledger needs; everything else is the site's |

Who has to move first: nobody. A standard dies when wallets and sites must adopt together (XLS-72d closed
with three comments). So a site has to gain on day one with no wallet having changed, which is what the
bridge in section 4 is for.

Left out on purpose: sessions, key exchange, a registry, a message-signing scheme, events outside the page
carrier, iframes, permission scopes, a built-in wallet list.

## 4. What is left to build

In order. Each lands as a spec section, SDK and kit code, tests, and a checker level where one applies.

1. **Run the link carrier between two real devices.** The return-URL shape runs in three engines, and is the
   measured fix for Firefox. The mailbox and the QR have only run in-process.
2. **Checker levels for the link and page carriers.** Today `byow-check` covers a wallet that is a website.
3. **A real extension** using the page carrier, to prove the relay shape in SPEC 9.
4. **The bridge to wallets that will not adopt BYOW.** The SDK accepts xrpl-connect's `WalletAdapter`
   objects as wallets, so a site that switches keeps every wallet xrpl-connect already supports and gains
   every BYOW wallet. xrpl-connect as read on 2026-11-11 (v1.0, MIT): adapters are registered only when its
   manager is constructed, and adding one is a nine-step fork-and-PR. The other direction comes later: BYOW as
   ONE generic adapter inside xrpl-connect, so that any BYOW wallet appears there with no per-wallet listing.
   That asks little of this repo, only that the site SDK's surface (connect, sign, sign and submit, chain
   ids) stays as small as an adapter's.
5. **`inbox`** (SPEC 18): what lets a phone wallet keep push notifications on its own service.
6. **A site endpoint for programs** (SPEC 18): sign-in for agents with no page and no QR.
7. **Multi-signing and Batch co-signing** as new methods.
8. **Same-tab return** on phones (SPEC 19.4).
9. ~~**The EVM profile**~~ **Built 2026-12-16**, with Stellar and Bitcoin: see section 4e.
10. ~~**A first production wallet conforms**~~ **Built 2026-11-11** (a passkey web wallet), live since
    2026-11-12: see section 4a.

## 4a. The first production wallet: what its conformance showed

The first production wallet is a passkey web wallet, live on mainnet, with its own connect wire and
integrators that depend on it. It was made to speak BYOW in an afternoon, without this repo's wallet kit,
and it passes `byow-check`'s 19 no-human checks on Chromium, WebKit and Firefox. What that taught:

- **A real wallet adds BYOW beside what it has.** It kept its own wire for its existing integrators and
  for its EVM side, which BYOW could not carry then (it can since 2026-12-16). One file translates a BYOW request into the wallet's own
  and back. That is the realistic adoption path for any wallet with users, and it cost about 250 lines.
- **The kit is optional, the parsers are not.** It has its own popup and review screens, so it did not
  use `createWalletServer`. It did reuse `src/protocol.ts` and `src/xrpl/profile.ts` as they are. Those two
  files are what a wallet with its own UI needs from this repo, and they are worth publishing on their own.
- **"Never alters" bit immediately, as it should.** The wallet used to add `tfSetNoRipple` to every trust line a
  site asked for. Over BYOW it refuses a trust line that does not carry the flag and says how to ask.
- **A wallet that waits for validation fits.** It submits and waits for the ledger before it answers. It
  returns the signed transaction with `submitted: true` and the validated result as `engine_result`, also
  when that result is a `tec`.
- **`byow-check` cannot drive a passkey.** Its interactive level clicked one selector, once. The wallet's approval
  is a touch and then a button, behind a credential the checker's browser does not hold. The checker needed
  a way to run against a wallet a person is operating. `--manual` is that (see section 4d); it has been run
  with a simulated person in three engines and not yet with a real passkey. Since 0.2.2 `--approve` may also name
  every button of an approval that takes several, for a wallet whose test build can be clicked.
- **Unpublished means vendored.** The wallet carries copies of three files from this repo. Every wallet and site
  that adopts before this is on npm will do the same, and the copies will drift.
- **The front door needs care on hosts that set COOP site-wide.** A redirect from `/.well-known/byow` carries
  headers too, and a `same-origin` COOP on it severs the opener. SPEC 7.6 should say so.
- **Policy is where adoption stalls, not protocol.** The wallet signed a Payment and a TrustSet for sites and
  refused a memo or a source tag. Blume's bridge sends both, and XRPLClaw sends a source tag, so neither
  could use it through BYOW. BYOW made that visible in one line of manifest; it could not make the
  decision. Its owner made it the same day, in two steps: first memos and source tags, then open signing
  as the wallet's core principle. It now signs any transaction a site sends, exactly as sent, and shows
  every field of it first (first-class screens for a payment, a trust line and an offer; field by
  field, drawn by each field's ledger type, for everything else; account handovers said in words). It
  refuses only what the ledger can't take and a sign-in statement for another site. That matches what
  this protocol always allowed a wallet to do, and it is the stance that makes BYOW worth adopting: a
  wallet that refuses whole classes of transaction is one a site can't rely on.
- **The kit's default policy is now the outlier.** The reference kit (`describeTx`) still renders
  Payment and TrustSet and refuses the rest. That wallet's field-by-field review is the better default for
  a kit people fork: every wallet built on it would sign any transaction and show all of it. Worth porting
  before the kit is published.
- **A wallet that rebuilds a request must carry every field through.** The wallet's popup rebuilt a site's
  transaction from its whitelist. Had the memo been lost there, the bridge payment would still have gone
  out, to the bridge, with nothing to route by. BYOW's `checkSignedTx` would have caught it, but only after
  the money moved, because the wallet submits before it answers. It now builds in one place and signs every
  accepted shape in a test that runs `checkSignedTx` on the result. That test belongs in the kit: any
  wallet built on it should get it for free.

## 4b. The first real site: Blume's bridge (not started)

Blume's swap, pad and lend are EVM apps, and can use `eip1193Provider` (SPEC 5.8) since 2026-12-16. Its bridge has an XRP Ledger side
that works with one wallet today, with payment rows to copy by hand for any other. That is where BYOW fits:

1. ~~The first production wallet signs what the bridge sends~~ Done 2026-11-11: memos, source tags,
   `SendMax`, any type.
2. The bridge offers "another wallet" beside its current one: `xrpl_connect` with a challenge where it uses
   that wallet's sign-in today, and `xrpl_signTransaction` for each payment it already builds. Its trust
   lines gain `Flags: 131072`. Its one-Batch path stays that wallet's; a BYOW wallet gets the two-payment path.
3. The bridge gets the site SDK from npm, or carries a copy.

## 4c. The first real site: XRPLClaw sign-in (built 2026-11-12, not deployed)

XRPLClaw's sign-in chooser gained "Another wallet": the user types a wallet's address,
and the server checks the proof with `verifySignIn` and the ledger. Run in Chromium, WebKit and Firefox
against a mainnet build of the toy wallet, and against a live passkey wallet up to its passkey screen.
Building it found three gaps, fixed in the spec and the verifier the same day:

- **A brand-new wallet is not on the ledger.** A fresh passkey-wallet account has never been funded, so `account_info`
  answers `actNotFound` and `keyMayActFor` had no AccountRoot to read. Only the master key can speak for an
  account that does not exist, so `keyMayActForAccount(address, key, null)` accepts exactly that (SPEC 5.2).
  A failed lookup is not "not found".
- **A site has more than one origin.** xrplclaw.com serves both the apex and `www` without a redirect.
  `verifySignIn` takes a list of the site's own origins (SPEC 14).
- **The verifier imported xrpl's own dependencies** (`ripple-keypairs`, `ripple-binary-codec`), which a
  strict installer does not hoist. It now imports only from `xrpl`, its declared peer.

Still vendored (the site carries copies of six files), which is the case for publishing to npm.

## 4d. Xahau, installable, and a checker worth running (built 2026-12-04, branch `xahau-check`)

- **Xahau is an XRPL-family chain, keyed by chain id.** `xrpl:21337` and `xrpl:21338` use the XRPL profile
  unchanged (SPEC 5.6). The wallet kit names the chain's coin (XAH) and fills `NetworkID`; the reference
  network list has Xahau's public servers. The verifier takes an injected **codec**
  (`{ decode, encode, encodeForSigning }`) because xrpl.js's takes no definitions, and this package imports
  only from `xrpl`: `xrplVerified({ codec })`, and `codec` on `checkSignedTx`, `checkSignedPayment` and
  `verifySignIn`. Verified with a real `ClaimReward` and a `URITokenBuy` (type 47, which the XRP Ledger reads
  as `XChainModifyBridge`), through `xahau-binary-codec` and through `ripple-binary-codec` given Xahau's
  `server_definitions`. The sign-in transaction was submitted to Xahau testnet and refused (SPEC Appendix B).
  Not done: a Xahau-capable reference signer (the kit's is xrpl.js's), and a measurement on Xahau mainnet.
- **It installs, as two packages from one repo** (as of 2026-12-04; the SDK has two small dependencies since, section 4e). `byow-protocol` is the SDK (npm refused `byow` as too close to existing names): `files`, a `prepack`
  that cleans and builds, version `0.2.0-draft.1`, no runtime dependencies and no command, so a site that installs it
  downloads no browser driver. `byow-check` (`check/`) is the checker: its own `package.json`, one command,
  one dependency (`playwright-core`), and one compiled file that carries the protocol parser, the verifier and
  xrpl.js, so a plain `npx byow-check@latest <wallet-url>` needs no peer dependency. Both were first published on
  2026-12-06; later versions are staged under `latest` by the release workflow and approved on npmjs.com.
- **`byow-check` is the tool to hand to a wallet author.** A preflight before any browser (URL allowed,
  loads, no COOP `same-origin`, SPEC 7.6); stable rule ids with a reason, a fix and a link per failure; a
  run that stops after one wait when the wallet never speaks; `--format json`; exit codes 0 to 5;
  `--browser all`; `--manual` for wallets only a person can operate; and the missing browser is one printed
  command (Chromium falls back to a Chrome or Edge already installed). The false pass on `manifest-clean` when
  no manifest had arrived is fixed. L2 failures now fail the run when level 2 was asked for. A 0.x break,
  with nothing published to break: ids are group-prefixed (`origin-lock` is `L1.origin-lock`), the report
  moved from `--json <file>` to `--format json` on stdout, and its shape changed.
- **Left:** `--manual` against a real passkey wallet; a link and a page carrier level (section 4, items 2
  and 3); a Xahau-capable reference signer.

## 4e. EVM, Stellar and Bitcoin, and an audit of what was there (built 2026-12-16)

**The audit came first, and found a hole in the published verifier.** `verifySignIn` in `0.2.0-draft.1` answered `ok: true`
(with `masterKey: false`) for a proof signed by any key and naming any account, and the README's server snippet looked only at
`ok`. A site that followed it let anyone sign in as anyone. The spec said a lookup was needed; the code said `ok`. Now
a key that is not the account's own is refused unless the caller says it will ask the ledger (SPEC 5.2). XRPLClaw does the
lookup, so it was not exposed. The rest of what the audit found, each with a regression test:

- A request with a field set to `undefined`, or an object the page went on editing, was signed and then refused as altered.
- A request past its expiry could still be signed, and submitted, when the user took long to approve.
- One dropped connection ended a mailbox request, on either side. An approved answer could be lost with it.
- `GET //` crashed a site that mounts the mailbox, and nothing bounded the mailbox's memory.
- `remember()` threw for a bare domain. A malformed answer left the site waiting for five minutes. An address in a field
  nobody listed was not checked before the user saw it. Cutting a name could split a character in two.

**Then the families.** What was decided, and why:

- **One `connect({ chains, challenge })` and one `verifyAccount()` for every chain.** A site names chains; what a proof looks
  like on each is the profile's business. That is the whole of "chain-agnostic" for a site's login.
- **Text families share one text (CAIP-122), and nobody parses it.** The verifier writes what it expects and compares.
  Two parsers that disagree are how one text comes to mean two things.
- **`eip155_connect`, and not `eth_requestAccounts` as 0.2 had sketched.** A sign-in has to be one approval and the wallet has to
  write the origin, and the known call can do neither. The other three EVM methods kept their names.
- **An own key proves itself, anything else asks the chain**, on all four families. Smart accounts take an `rpc`, and are refused
  without one.
- **Two runtime dependencies, `@noble/curves` and `@noble/hashes`.** The SDK had none. Checking an EVM or a Stellar signature
  takes a curve, and writing one here would be worse than depending on two audited packages that depend on nothing else. The
  core, the site SDK and the wallet kit still import nothing (a test holds them to it), so a site that bundles only those
  ships neither. `xrpl` and `@scure/btc-signer` are optional peers, each needed for its own chain only.
- **Existing software keeps working in both directions.** `eip1193Provider` gives viem, ethers and wagmi a BYOW wallet;
  `discoverInjectedWallets` gives a BYOW site the extensions people have. Nobody has to move first.
- **Flare needed nothing.** It is an EVM chain with a number, like the XRPL EVM.

**Then a second read, before anything was pushed**, of Stellar, Bitcoin, the core and the documentation, each in a copy of its own,
that counted only what could be made to happen. EVM had a narrower one, of correctness against the standards and other libraries:
somebody should still try to break it. None of this is an audit by anyone outside the project. What it found is fixed, with a test
for each. Three things are worth knowing for whoever writes the next family:

- **Ask what else a signature could mean.** On Bitcoin a signed message is a transaction, so the method that signs transactions could
  sign a login to another site. The rule "no sign-in for anybody else" has to hold for every method that signs, not for the one
  that signs messages.
- **Ask which network a signature is for.** On EVM chains and Stellar it says so. On Bitcoin, and on the XRP Ledger below network
  id 1025, it does not, and a wallet with one key on the real network and a test one can be asked for play money and give the
  real kind. **Any wallet that signs whatever fields a site sets should check this in its own code.** The first rule written here
  was wrong in both directions. It refused every number a site filled in on a test network, which is what xrpl.js's `autofill`
  does, though only the expiry decides. And it let a `NetworkID` through, with which a payment in test XRP is one in real XAH.
  Two payments, signed for testnet and taken by two other test networks, proved it the same day (SPEC 5.3, Appendix E).
- **Silence says something too.** A wallet that answered `internal` at once when there was too little money told any page what the
  account could pay. Now the user hears it first, and the site only after they have acted.

In the core, some of what it found had been there since 0.2's first day:

- **A sign-in made over a link looked like one made on the site.** Anybody can make a link that "answers to" a site: through a page of
  it that redirects, or a mailbox it runs. Whoever made the link read the proof, and the site's server could not tell. A proof
  made over a link now says where its answer goes, and a server takes one only for addresses it has listed (SPEC 8.6).
- **One link could be paid twice**: when the first answer was lost and the user scanned again, or with the link open in two
  windows. And a tap that a phone delivered twice told the site "busy" while the user was paying.
- **A couple of kilobytes of nested nothing kept a login server busy for seconds** in xrpl.js's decoder. This was in
  `0.2.0-draft.1` too.
- **A wallet in the page was handed the very object that its answer was checked against.**
- **The spec allowed an opener policy on wallet pages that cuts them off** in every engine. It had been written down as "unmeasured".
- **The checker passed wallets that connect well and then sign nonsense.** It now approves one signature for every method that signs,
  each made so that it can do nothing.
- **A wallet closed while it was sending a payment told the site that the user had refused.** The site SDK took every closed window for
  a no, and the wallet kit said nothing on its way out, so a site would ask again and the user would pay twice. The spec
  warned of exactly that a paragraph further on, about timeouts. Now the wallet says what it has signed as its window goes, and the site
  waits for that (SPEC 7.7). A wallet that had met the problem on a wire of its own pointed here.
- **A site that asked for no time limit got the shortest one.** A timer cannot wait longer than about 24.8 days, and one asked to,
  `Infinity` included, fires at once: the window was shut on the user within a second, and a link said that it ends at "Infinity",
  which no wallet can read. Every limit a site or a wallet sets is now held to what a timer can do (`src/timers.ts`). The same
  wallet's audit found it, in its own SDK first.

**Left:** a page with no origin of its own (a sandboxed frame, a file opened from disk) cannot be heard by any wallet's window, and
is told only that the wallet did not answer in time: measure it, then refuse it up front and say why; somebody trying to break the EVM family, as was done for the others; Bitcoin multisig and Stellar contract accounts cannot
sign in; Stellar's contract authorization entries; a bridge to the Stellar and Bitcoin extensions people have (each has its own
interface, and neither chain has an EIP-6963); a real hardware wallet on any family; payments on a mainnet.

## 5. Prove before anything freezes

- Real Safari, mobile browsers and in-app browsers. Nothing has been measured on a phone, above all not what a wallet's tab still
  says when a phone closes it (SPEC 7.7).
- A real Ledger signs the sign-in transaction. If it refuses a zero fee or sequence, the expiry lock alone
  was refused on testnet (SPEC Appendix B), so the template can shed locks.
- A native app claims `/.well-known/byow` as a universal link on iOS and Android.
- Three wallets of different kinds, built from the docs by someone who did not write them.
- The name. npm refused `byow` (too close to existing names) and the `byow` npm scope belongs to someone else,
  so the SDK is `byow-protocol` (2026-12-06). One web search found no standard by the name. The `byow:` scheme
  is unchecked.

## 6. Decisions that are Shane's

- The spec's licence. The code is MIT; a spec is usually CC0 so anyone can implement it.
- ~~When this goes public, and where~~ Public on GitHub, in its own org `byow-protocol`, since 2026-11-12.
- Whether to take it to XRPL Commons, or to the XLS process as a draft.
