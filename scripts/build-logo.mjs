// Draws the BYOW logo into assets/: the label (the logo), the mark, the wordmark, an avatar and GitHub's social
// preview. Change the drawing here and run `node scripts/build-logo.mjs`; never edit the files it writes by hand.
// The PNGs need Playwright's Chromium (`npx playwright install chromium`).
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "assets");
mkdirSync(out, { recursive: true });

const INK = "#16181d";
const PAPER = "#f5f2ea";
const KRAFT = "#c4925a";
/** The bag is always kraft. The wallet is yours: any colour. These are the risograph inks the brand uses; pink leads. */
const WALLETS = {
  pink: "#ff48b0",
  blue: "#0078bf",
  sun: "#ffb511",
  green: "#00a95c",
  purple: "#765ba7",
  orange: "#ff6c2f",
  mint: "#82d8d5",
  ink: INK,
};
const n = (x) => +x.toFixed(2);

/*
 * The mark: a paper bag with a wallet dropped in it, on a 64 grid. Bring your own, as in BYOB.
 * - The bag is a rectangle whose top is pinked (cut in a zigzag, as a paper bag's mouth is).
 * - The wallet is a rounded rectangle with its clasp on the right edge, turned -16 degrees so it reads as
 *   dropped in rather than resting on top like a lid. A gap cut around the bag keeps the two apart, so the
 *   drawing works in one colour and on any background.
 * - Two cuts of one drawing. "full" from 32px up. "small" at 24px and under, where seven teeth and the
 *   clasp's dot turn to mush: four deeper teeth, a wider gap, a heavier clasp line, no dot.
 * - Tried and dropped on 2026-11-12: a bottle cap with a W (too close to WordPress's mark), five big teeth
 *   (a mouth biting a wallet), a flared bag (a cupcake liner), a side panel (it didn't come through).
 *
 * The label (December 2026, the logo since then): the same bag, taller, carries the name printed in ink, the
 * way a real paper bag carries a brand, and the wallet peeks out of it, lifted 2.5 and turned 4 back. It
 * replaced a lockup of the mark beside a thin monoline wordmark, which read dull and was thin beside the bag.
 */
const CUTS = {
  full: { bag: { x0: 15, x1: 49, top: 29, depth: 3, teeth: 7, bottom: 58, r: 2.5 }, gap: 5, clasp: 2.6, dot: 1.9 },
  small: { bag: { x0: 14, x1: 50, top: 30, depth: 5, teeth: 4, bottom: 58, r: 2.5 }, gap: 8, clasp: 4, dot: 0 },
};
const WALLET = { x: 19, y: 10, w: 26, h: 23, r: 4.5 };
const CLASP = "M45 13H39.5a3.5 3.5 0 0 0-3.5 3.5v2.5a3.5 3.5 0 0 0 3.5 3.5H45";
const DOT = { cx: 40.1, cy: 17.75 };

/*
 * The name, as outlines, so no file needs a font: "byow" in Gabarito ExtraBold (weight 800), shaped by
 * HarfBuzz with the font's kerning. On the bag: 12.6 high at tracking -0.6, centred on x 32, baseline 53.2.
 * The wordmark: 100 high at tracking -4.5%, centred on 0, baseline 0. Gabarito is under the SIL Open Font
 * License (assets/fonts/OFL.txt). To change the word, outline it again from assets/fonts/Gabarito.ttf.
 */
const WORD_ON_BAG =
  "M21.95 53.36Q21.16 53.36 20.56 52.97Q19.96 52.58 19.63 51.85Q19.29 51.12 19.29 50.11Q19.29 49.04 19.62 48.32Q19.94 47.59 20.54 47.23Q21.13 46.87 21.93 46.87Q22.76 46.87 23.41 47.28Q24.05 47.7 24.42 48.43Q24.79 49.17 24.79 50.11Q24.79 51.05 24.42 51.79Q24.06 52.53 23.43 52.95Q22.79 53.36 21.95 53.36ZM18.43 53.2V44.62H20.48V48.85H20.36V51.51H20.48L19.95 53.2ZM21.55 51.4Q22.04 51.4 22.38 51.04Q22.71 50.68 22.71 50.11Q22.71 49.55 22.38 49.19Q22.04 48.82 21.55 48.82Q21.06 48.82 20.72 49.19Q20.37 49.55 20.37 50.12Q20.37 50.68 20.72 51.04Q21.06 51.4 21.55 51.4Z M26.7 52.84 24.21 47.03H26.26L28.68 52.68ZM25.48 55.59 29.13 47.03H31.18L27.53 55.59Z M33.81 53.36Q32.84 53.36 32.1 52.95Q31.37 52.53 30.95 51.8Q30.54 51.07 30.54 50.12Q30.54 49.17 30.95 48.44Q31.37 47.7 32.1 47.28Q32.84 46.87 33.81 46.87Q34.78 46.87 35.52 47.28Q36.26 47.7 36.67 48.44Q37.08 49.17 37.08 50.12Q37.08 51.07 36.67 51.8Q36.26 52.53 35.52 52.95Q34.78 53.36 33.81 53.36ZM33.81 51.37Q34.34 51.37 34.68 51.02Q35.02 50.68 35.02 50.11Q35.02 49.54 34.68 49.2Q34.34 48.85 33.81 48.85Q33.29 48.85 32.95 49.2Q32.61 49.54 32.61 50.11Q32.61 50.67 32.95 51.02Q33.29 51.37 33.81 51.37Z M38.34 53.2 36.52 47.03H38.51L39.86 51.9H39L40.58 47.03H42.12L43.71 51.9H42.84L44.19 47.03H46.1L44.27 53.2H42.41L41.01 49.17H41.69L40.28 53.2Z";
const WORDMARK = {
  box: "-118 -78 236 104",
  d: "M-80.14 1.31Q-86.44 1.31 -91.18 -1.82Q-95.93 -4.94 -98.6 -10.73Q-101.28 -16.52 -101.28 -24.5Q-101.28 -33.02 -98.68 -38.76Q-96.08 -44.5 -91.37 -47.38Q-86.67 -50.26 -80.3 -50.26Q-73.73 -50.26 -68.6 -46.96Q-63.47 -43.65 -60.56 -37.84Q-57.64 -32.02 -57.64 -24.5Q-57.64 -17.05 -60.52 -11.19Q-63.4 -5.32 -68.45 -2.01Q-73.5 1.31 -80.14 1.31ZM-108.06 0V-68.1H-91.86V-34.54H-92.78V-13.4H-91.86L-96.02 0ZM-83.33 -14.26Q-79.42 -14.26 -76.77 -17.15Q-74.12 -20.04 -74.12 -24.5Q-74.12 -28.94 -76.77 -31.85Q-79.42 -34.77 -83.33 -34.77Q-87.21 -34.77 -89.94 -31.85Q-92.66 -28.94 -92.66 -24.48Q-92.66 -20.01 -89.94 -17.14Q-87.21 -14.26 -83.33 -14.26Z M-42.23 -2.83 -61.99 -48.95H-45.67L-26.51 -4.13ZM-51.89 19 -22.93 -48.95H-6.61L-35.58 19Z M14.46 1.31Q6.8 1.31 0.95 -2Q-4.9 -5.3 -8.19 -11.11Q-11.48 -16.93 -11.48 -24.42Q-11.48 -32 -8.19 -37.81Q-4.9 -43.63 0.95 -46.94Q6.8 -50.26 14.46 -50.26Q22.22 -50.26 28.09 -46.94Q33.96 -43.63 37.22 -37.81Q40.49 -32 40.49 -24.42Q40.49 -16.93 37.22 -11.11Q33.96 -5.3 28.09 -2Q22.22 1.31 14.46 1.31ZM14.47 -14.49Q18.66 -14.49 21.38 -17.27Q24.09 -20.04 24.09 -24.5Q24.09 -29.03 21.38 -31.78Q18.66 -34.54 14.47 -34.54Q10.34 -34.54 7.67 -31.79Q5 -29.03 5 -24.55Q5 -20.06 7.67 -17.27Q10.34 -14.49 14.47 -14.49Z M50.74 0 36.26 -48.95H52.08L62.79 -10.3H55.92L68.47 -48.95H80.71L93.33 -10.3H86.46L97.17 -48.95H112.3L97.74 0H83.04L71.86 -31.98H77.31L66.13 0Z",
};

function bagPath({ x0, x1, top, depth, teeth, bottom, r }) {
  const w = (x1 - x0) / teeth;
  let d = `M${x0} ${top}`;
  for (let i = 0; i < teeth; i++) d += `L${n(x0 + w * (i + 0.5))} ${top - depth}L${n(x0 + w * (i + 1))} ${top}`;
  return d + `V${bottom - r}A${r} ${r} 0 0 1 ${x1 - r} ${bottom}H${x0 + r}A${r} ${r} 0 0 1 ${x0} ${bottom - r}Z`;
}

/**
 * The drawing without its <svg>, so a page can place it. `id` names its mask: unique per page.
 * `bottom` makes the bag taller, `lift` and `turn` pose the wallet, `word` prints the name on the bag.
 */
function mark(id, { cut = "full", bag = "currentColor", wallet = "currentColor", bottom, lift = 0, turn = -16, word } = {}) {
  const c = CUTS[cut];
  const b = bagPath({ ...c.bag, bottom: bottom ?? c.bag.bottom });
  const pose = (lift ? `translate(0 ${lift}) ` : "") + `rotate(${turn} 32 21)`;
  return (
    `<defs><mask id="${id}" maskUnits="userSpaceOnUse" x="-8" y="-8" width="80" height="80">` +
    `<rect x="-8" y="-8" width="80" height="80" fill="#fff"/>` +
    `<g transform="${pose}"><path d="${CLASP}" fill="none" stroke="#000" stroke-width="${c.clasp}"/>` +
    (c.dot ? `<circle cx="${DOT.cx}" cy="${DOT.cy}" r="${c.dot}" fill="#000"/>` : "") +
    `</g><path d="${b}" fill="#000" stroke="#000" stroke-width="${c.gap}" stroke-linejoin="round"/></mask></defs>` +
    `<g transform="translate(0 -0.5)"><g mask="url(#${id})">` +
    `<rect transform="${pose}" x="${WALLET.x}" y="${WALLET.y}" width="${WALLET.w}" height="${WALLET.h}" rx="${WALLET.r}" fill="${wallet}"/>` +
    `</g><path d="${b}" fill="${bag}"/>` +
    (word ? `<path d="${WORD_ON_BAG}" fill="${word}"/>` : "") +
    `</g>`
  );
}

const LABEL_BOX = "9 1 46 65";
const label = (id, wallet) => mark(id, { bag: KRAFT, wallet, bottom: 64, lift: -2.5, turn: -12, word: INK });

const svg = (box, body) => {
  const [, , w, h] = box.split(" ");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}" width="${w}" height="${h}">${body}</svg>\n`;
};

const files = {
  "byow-logo.svg": svg(LABEL_BOX, label("byow-logo", WALLETS.pink)),
  ...Object.fromEntries(
    Object.entries(WALLETS)
      .filter(([name]) => name !== "pink")
      .map(([name, colour]) => [`byow-logo-${name}.svg`, svg(LABEL_BOX, label(`byow-logo-${name}`, colour))]),
  ),
  "byow-mark.svg": svg("0 0 64 64", mark("byow-mark")),
  "byow-mark-small.svg": svg("0 0 64 64", mark("byow-mark-small", { cut: "small" })),
  "byow-mark-color.svg": svg("0 0 64 64", mark("byow-mark-color", { bag: KRAFT, wallet: WALLETS.pink })),
  "byow-wordmark.svg": svg(WORDMARK.box, `<path d="${WORDMARK.d}" fill="currentColor"/>`),
};
// What this script no longer draws goes, so assets/ holds exactly what it draws.
for (const f of readdirSync(out)) if (/^byow-.*\.svg$/.test(f) && !(f in files)) rmSync(path.join(out, f));
for (const [name, body] of Object.entries(files)) writeFileSync(path.join(out, name), body);

// The PNGs, set in the brand's type: Gabarito for headlines, Figtree for sentences (assets/fonts, OFL).
const font = (family, file) =>
  `@font-face { font-family: ${family}; font-weight: 300 900; src: url(data:font/ttf;base64,${readFileSync(
    path.join(out, "fonts", file),
  ).toString("base64")}) format("truetype"); }`;
const page = (w, h, css, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>${font("Gabarito", "Gabarito.ttf")}${font("Figtree", "Figtree.ttf")}
html, body { margin: 0; } body { width: ${w}px; height: ${h}px; background: ${PAPER}; color: ${INK}; overflow: hidden; }
${css}</style></head><body>${body}</body></html>`;
const labelSvg = files["byow-logo.svg"];

// GitHub's social preview, 1280x640, uploaded by hand (the repository's Settings, then Social preview).
const preview = page(
  1280,
  640,
  `body { display: flex; align-items: center; gap: 72px; padding: 0 0 0 128px; box-sizing: border-box; }
  body > svg { width: 300px; height: auto; flex: none; }
  h1 { font: 800 92px/0.98 Gabarito; letter-spacing: -0.03em; margin: 0; }
  p { font: 500 34px/1.3 Figtree; color: #5c5850; margin: 26px 0 0; }
  small { display: block; font: 600 22px Figtree; color: #8a857b; margin-top: 54px; letter-spacing: 0.01em; }`,
  `${labelSvg}<div><h1>Bring your own<br>wallet.</h1><p>Any site. Any wallet.<br>Even one made last night.</p>
  <small>Open source &nbsp;·&nbsp; XRPL and Xahau &nbsp;·&nbsp; github.com/byow-protocol/byow</small></div>`,
);
// A square avatar for the GitHub organisation: the label on paper, centred a touch low so the wallet has air.
const avatar = page(
  1000,
  1000,
  `body { display: grid; place-items: center; } body > svg { width: auto; height: 640px; margin-top: 30px; }`,
  labelSvg,
);

const browser = await chromium.launch();
for (const [name, html, w, h] of [
  ["social-preview.png", preview, 1280, 640],
  ["avatar.png", avatar, 1000, 1000],
]) {
  const tab = await browser.newPage({ viewport: { width: w, height: h } });
  await tab.setContent(html);
  await tab.evaluate(() => document.fonts.ready);
  await tab.screenshot({ path: path.join(out, name) });
  await tab.close();
}
await browser.close();

console.log(`logo drawn: ${Object.keys(files).join(", ")}, social-preview.png, avatar.png`);
