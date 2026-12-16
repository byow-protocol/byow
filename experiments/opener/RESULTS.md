# Opener isolation, measured 2026-10-02

`node run.mjs [chromium|webkit|firefox]` (Playwright 1.62.0, headless, three loopback origins, real clicks).

A dapp opens an arbitrary-URL "wallet". The wallet runs `opener.location = phish`, then 300 ms later
`opener.top.location = phish`. We record whether the dapp's tab ended up on the phishing page.

- **A**: dapp calls `window.open` directly.
- **B**: dapp calls `window.open` from a hidden same-origin `about:blank` iframe that already existed at click time.
- **C**: as B, but the iframe is created inside the click handler.

| Engine | A | B | C |
|---|---|---|---|
| Chromium 151.0.7922.34 | popup opened, **tab hijacked** | opened, both attempts `SecurityError`, tab untouched | same as B |
| WebKit 26.5 | **hijacked** | contained | same as B |
| Firefox 153.0 | **hijacked** | `opener.location` blocked, **`opener.top.location` succeeded: hijacked** | same as B (hijacked) |

Conclusions:

1. A popup opened to a user-supplied URL can replace the site's tab in every engine. This is a hazard a connect layer
   for one wallet never faces, because its wallet URL is a constant.
2. Opening from a same-origin iframe contains it in Chromium and WebKit. It does not in Firefox.
3. The iframe does not need to exist before the click in any of the three engines.
4. Firefox needs a transport with no opener (SPEC section 14).

Not measured: real Safari on iOS or macOS (Playwright's WebKit is not Safari), Firefox on Android, in-app
browsers, headed mode.

## Popup blockers, measured 2026-12-16

`node blockers.mjs`: a real click, then `window.open` after a delay, with the engine's popup blocker on.

| Engine | 0 ms | 100 ms | 900 ms | 2 s | 4.5 s | 7 s |
|---|---|---|---|---|---|---|
| Chromium 151.0.7922.34 (the full browser) | opened | opened | opened | opened | opened | **blocked** |
| Firefox 153.0 | opened | opened | opened | opened | opened | **blocked** |
| WebKit 26.5 | opened | opened | opened | opened | opened | opened: no blocker in Playwright's build |

So in two engines a click is good for about five seconds, which leaves room for what viem and ethers do of their own before
they ask a wallet (`test/e2e/evm.e2e.ts` runs both with the blockers on). Nothing is known about Safari, which is said to be
the strictest, so the SDK opens the window inside the click and needs none of this.

## Opener policies, measured 2026-12-16

`node coop.mjs`: the site opens the wallet from a same-origin iframe, the wallet posts one message to its opener, and we see whether
it is heard, with each value of `Cross-Origin-Opener-Policy` on one side at a time.

| Sent by | Value | Chromium 151 | WebKit 26.5 | Firefox 153 |
|---|---|---|---|---|
| the wallet | none, `unsafe-none` | heard | heard | heard |
| the wallet | `same-origin-allow-popups` | **cut off** | **cut off** | **cut off** |
| the wallet | `noopener-allow-popups` | **cut off** | **cut off** | heard |
| the wallet | `same-origin` | **cut off** | **cut off** | **cut off** |
| the site | none, `unsafe-none`, `same-origin-allow-popups`, `noopener-allow-popups` | heard | heard | heard |
| the site | `same-origin` | **cut off** | **cut off** | **cut off** |

The spec used to forbid only `same-origin` on the wallet's page. `same-origin-allow-popups` sounds as if it were made for this, and it is
for the page that does the opening.
