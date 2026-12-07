# The BYOW logo

**The label:** a kraft paper bag printed with the name, and a wallet peeking out of it. Bring your own, as in
BYOB: you show up with what you like, and nobody checks a list at the door. The bag is always kraft; the wallet
is any colour, because it is yours.

`scripts/build-logo.mjs` draws every logo file here. Change the script and run `node scripts/build-logo.mjs`;
never edit an SVG or a PNG by hand.

| File | Use it for |
|---|---|
| `byow-logo.svg` | **The logo**, with a pink wallet. Works on light and dark backgrounds: the gaps are cut out, not painted. |
| `byow-logo-<colour>.svg` | The same with another wallet: `blue`, `sun`, `green`, `purple`, `orange`, `mint`, `ink` (not on a dark background). |
| `byow-mark-color.svg` | The plain bag, unprinted, with a pink wallet: icons, favicons and buttons at 32px and under. |
| `byow-mark.svg` | The plain bag in one colour, from 32px up. Inline, it takes the text colour (`currentColor`), so it sits on any button; as an `<img>` it is black. |
| `byow-mark-small.svg` | The same at 24px and under: fewer, deeper teeth, a wider gap, no dot. |
| `byow-wordmark.svg` | The name alone, in one colour (`currentColor`). |
| `avatar.png` | A square avatar, 1000×1000: the logo on paper. |
| `social-preview.png` | GitHub's social preview (the repository's Settings, then Social preview), 1280×640. |
| `media/` | The four loops in the README, 720px GIFs. |
| `fonts/` | The brand's type: Gabarito (headlines and the name) and Figtree (sentences), under the SIL Open Font License (`fonts/OFL.txt`). |

| Colour | |
|---|---|
| Kraft `#c4925a` | The bag. Always. |
| Ink `#16181d` | Type, and the name on the bag. |
| Paper `#f5f2ea` | The ground. |
| Pink `#ff48b0`, blue `#0078bf`, sun `#ffb511`, green `#00a95c`, purple `#765ba7`, orange `#ff6c2f`, mint `#82d8d5` | Wallets. Risograph inks, every wallet a different one. |

A "Bring your own wallet" button: the plain bag (`byow-mark-color.svg`) beside the words, on ink or paper.
BYOW never shows, names or ranks a real wallet; drawings of wallets are anonymous, and example wallets live at
`.example` domains.
