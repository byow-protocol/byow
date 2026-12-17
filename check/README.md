# byow-check

Does this wallet speak [BYOW](https://github.com/byow-protocol/byow)? `byow-check` runs a wallet in a real
browser against the spec's raw protocol and says, rule by rule, what passes and what does not: the XRP Ledger, EVM chains,
Stellar and Bitcoin, whichever the wallet offers.

```bash
npx byow-check@latest <wallet-url> [flags]
npx byow-check@latest https://wallet.example/                   # levels 0 and 1: nobody needed
npx byow-check@latest wallet.example                            # a bare domain means /.well-known/byow
npx byow-check@latest http://localhost:5174/ --approve '#approve' --reject '#reject'
npx byow-check@latest wallet.example --manual                   # level 2 with a person at the keyboard
```

It checks, in this order, with no browser: the URL is one a site may open, the page loads, and it does not send
a `Cross-Origin-Opener-Policy` other than `unsafe-none` (which cuts the window a site talks through). Then it opens the
wallet and runs level 0 (handshake and messages), level 1 (safety before any UI) and, if you ask, level 2
(rejecting, approving to get a sign-in proof that verifies, and approving a signature for every method that signs, judged
the way a site would). Nothing that level 2 has approved can do anything on any chain. A rule about connecting or signing
is asked once for every method the wallet offers, and one run reports all that fail. Every rule has a stable id such as
`L1.origin-lock`. For a failure it says what it saw, why that matters, what to change, and links to the section
of [SPEC.md](https://github.com/byow-protocol/byow/blob/main/SPEC.md) that says so.

| Flag | |
|---|---|
| `--approve <css> --reject <css>` | Level 2 by clicking the wallet's own buttons. If approving takes more than one, name them all (from 0.2.2): `--approve '#unlock, #approve'`. |
| `--manual` | Level 2 by a person: a visible browser opens the wallet and the checker says what to click. For passkey and hardware wallets. It never relaxes a check. |
| `--browser chromium\|webkit\|firefox\|all` | Default chromium. `all` runs the three and summarises each. |
| `--headed` | Show the browser for levels 0 and 1 as well. |
| `--rpc <url>` | An EVM node for the wallet's EVM chain. Needed only for level 2 of a wallet whose account is a contract: nobody but its contract can check that sign-in. |
| `--format json` | One JSON document on stdout: stable keys, every result with its rule, reason, fix and link. |
| `--no-color` | Colour is only used on a terminal, and never when `NO_COLOR` is set. |
| `--help`, `--version` | |

| Exit code | Meaning |
|---|---|
| 0 | Every check that ran passed. |
| 1 | A check failed, or the wallet page sends a `Cross-Origin-Opener-Policy` that cuts it off. |
| 2 | Usage error. |
| 3 | The wallet URL was refused (not https, or has credentials) or could not be reached. |
| 4 | A browser is not installed. The message prints the exact install command. |
| 5 | The checker itself failed: a bug, please report it. |

When more than one applies, 1 wins, then 5, then 4. In the JSON report, a browser that was not installed (or that
fell over) shows as `missing` (or `crashed`) on its entry in `runs`.

It needs a browser. It uses Playwright's (`npx playwright-core install chromium`: the exact command is printed
when one is missing), and for Chromium it falls back to a Chrome or Edge already on the machine.

A passing report is advisory: it cannot tell whether an approval screen is honest or how keys are stored
(SPEC 15). The checker never changes to let a wallet pass.

MIT. Built from [byow-protocol/byow](https://github.com/byow-protocol/byow) (`check/`); the SDK is the separate
package `byow-protocol`.
