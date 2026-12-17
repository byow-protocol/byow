# Building a BYOW wallet with an AI agent

Give the agent this file, `SPEC.md`, and `examples/toy-wallet/`. The goal is a wallet that passes `byow-check`,
so the loop below ends on a number and not on the agent's opinion.

## Prompt

> Build a BYOW wallet as a static website, for these chains: `<chains, e.g. xrpl:0 and eip155:1440000>`. Use
> `createWalletServer`, `answerLinkInPage` and `combine` from `byow-protocol/wallet`, and the handlers of each chain's
> family (`byow-protocol/xrpl/wallet`, `/evm/wallet`, `/stellar/wallet`, `/bitcoin/wallet`), put together the way
> `examples/toy-wallet` puts them. You write three things: a `signer` per family (where the key lives, how it
> unlocks, and which `chains` it is for; its only job is to sign), a `network` per family, and one `review` object (the approve screen, the same for
> every chain). Do not write your own message handling, encoding or sign-in text: the kit owns them.
>
> Take the shape from the toy wallet and not its shortcuts. It keeps one secret in localStorage and signs with the
> package's `/signer` modules, which hold a key in memory: those are for demos. Yours implements the `XrplSigner`,
> `EvmSigner`, `StellarSigner` and `BitcoinSigner` interfaces. The networks in those modules (`rpcNetwork`, `horizon`,
> `esploraNetwork`, `xrplJsNetwork`) are fine to use with servers of your own choosing.
>
> Hard rules:
> 1. On every approve screen, show `origin` verbatim and large, above everything else. When `origin` is
>    null, say "Unknown site". When `originProof` is `"delivery"`, say the answer will be sent there. Show `network` too:
>    real money and test money look alike without it.
> 2. Put every string you display in the DOM with `textContent`. Never `innerHTML`.
> 3. Serve with `Cross-Origin-Opener-Policy: unsafe-none` (any other value cuts you off from the site), a CSP of
>    `script-src 'self'; connect-src 'self' https: wss:; frame-ancestors 'none'; base-uri 'none'`, and
>    `Referrer-Policy: no-referrer`. `connect-src` has to allow any https host: a request from another device is fetched from
>    the site that made it. Answer at `/.well-known/byow` as well, with the wallet or a redirect to it, so that people can
>    use it by typing just its domain.
> 4. Never log, send or store the seed anywhere except the key store you were told to use. Never ask a
>    user to paste a seed into a page that a site opened. Give each family of chains a key of its own, and test networks
>    another: on Bitcoin and the XRP Ledger a signature does not say which network it is for, so with one key on both, a
>    request for test money can be good for the real kind. The kit refuses to sign what the real ledger would take too.
> 5. Sign what the site sent or refuse it. Never change a field to something you like better, and never add
>    a tag or a memo of your own.
> 6. Show every row the kit gives you, its `warn` beside it, and the `fee`. A row left out is something the user signed
>    without knowing. When `askedAccount` differs from `address`, say so: approving will fail. After a row labelled
>    "Problem" nothing is signed whatever the user presses; the site hears about it only then. Do not add transaction types the
>    review screen cannot fully describe. If you add one, pass a `describe` function, and list the type in `transactions`
>    where the family has types.
> 7. If the wallet is for real money, use your own node or a provider you trust in `network`. Whoever answers it learns
>    which addresses belong to one person.
>
> Then run `npx byow-check@latest <your wallet URL> --approve <approve button selector> --reject <reject button selector>`
> and fix everything that fails. Each failure names a rule, says why it matters and what to change, and links to
> the section of SPEC.md. Report the final pass count. Do not edit `byow-check` to make it pass.

## The loop

```bash
npx byow-check@latest "http://localhost:5174/" --approve '#approve' --reject '#reject'
```

(In a checkout of this repo, `npm run check -- <url> ...` is the same command.) Level 2 approves a sign-in and one signature
for every method that signs, and checks them the way a site does. Signed, none of them can do anything on any chain.

A preflight, then three levels. Exit code 0 means every check that ran passed; `--help` lists the others
(1 a check failed, 3 the URL could not be reached, 4 a browser is missing). Run it with `--browser all`
(or `webkit` and `firefox` one at a time): popup behaviour differs, and Safari is the strictest. `--format json`
gives a report a script or an agent can read.

The checker finds out from your manifest which families you offer, and asks every question about connecting and signing once
for each method. If your account is a smart account, add `--rpc <a node for its chain>`.

If your wallet cannot be clicked by a script (a passkey, a hardware device), use `--manual` instead of
`--approve` and `--reject`: the checker opens the wallet in a visible browser and tells you what to click.
It judges the answers the same way. Do not weaken a wallet or the checker to make it pass.

## Four things to get right

- **What a signer returns.** Per family it gets: on the XRP Ledger a whole transaction to sign, and on every
  other chain 32 bytes the kit has hashed. EVM wants 65 bytes as hex (r, s, v), Stellar 64 bytes of ed25519, Bitcoin 64 bytes
  (r and s), ECDSA for `bc1q...` and Schnorr with the tweaked key for `bc1p...`. The kit checks these 32-byte answers
  before they leave, so a mistake never becomes a bad signature on a chain. For the XRP Ledger, give `xrplHandlers`
  something to read the answer with: `check: checkSignedTx`, from `byow-protocol/xrpl/verify`. **The site hears only
  `internal`. The reason is in your wallet's own console**, or goes to `onError` if you give `createWalletServer` one.
- **What a network does when the node does not answer.** It throws. An empty list of coins or a made-up fee is worse
  than an error. The kit turns a failure into a "Problem" on the review screen.
- **One address per network.** A Bitcoin key has a different address on each kind of network: `getAccount(chain)` is told
  which.
- **People close windows.** The kit's handlers say what they have signed before they submit it, so that a site hears of a payment
  that is on its way even when the window is closed just then. If you write a handler of your own that goes on working after it
  has signed something, call `ctx.signed(answer)` first. A site takes a window that closes without a word for the user's no and
  asks again, and the user pays twice (SPEC 7.7).

## Other kinds of wallet

The checker covers a wallet that is a website. The same core serves the other two carriers, and those are not
checked by a tool yet (SPEC 15):

- **A phone or desktop app, a script, an agent**: build the core with `createWalletCore` and call
  `answerLink(core, link)` with whatever the user scanned, tapped or pasted. It needs `fetch` and WebCrypto. The kit
  gives one link one answer, however often it is scanned or tapped, so nobody pays twice. It keeps what it answered in
  localStorage; where there is none, pass `answers`, a store that outlives the app. What it throws is for the user to read.
- **A browser extension**: call `announceWallet(core, { request, origin })` from the script injected into the
  page, with `request` relaying to the extension's own world. Do not run the core in the page's world: the
  page controls it (SPEC 9).

## What a passing report does not tell you

It does not tell you the approve screen is honest, that keys are stored well, that a payment of yours goes through (the
checker approves nothing that could do anything), or that replies avoid `"*"`. Read
SPEC section 15. For a wallet that will hold real money, a person reads the review screen code and the key code.
The kit exists so that is a short read.
