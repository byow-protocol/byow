// How long after a click may a page still open a window? node experiments/opener/blockers.mjs
// Chromium's popup blocker is in the full browser and not in its headless shell, and Playwright turns it off unless told not to.
// Playwright's WebKit has no way to turn one on, so its row only shows that windows open.
import { chromium, firefox, webkit } from "playwright";

const DELAYS = [0, 100, 900, 2000, 4500, 7000];
const engines = {
  chromium: () => chromium.launch({ channel: "chromium", ignoreDefaultArgs: ["--disable-popup-blocking"] }),
  firefox: () => firefox.launch({ firefoxUserPrefs: { "dom.disable_open_during_load": true } }),
  webkit: () => webkit.launch(),
};
for (const [name, launch] of Object.entries(engines)) {
  const browser = await launch();
  const page = await (await browser.newContext()).newPage();
  await page.setContent("<button id=b>open</button>");
  const row = [];
  for (const ms of DELAYS) {
    await page.evaluate((delay) => {
      window.result = undefined;
      document.getElementById("b").onclick = () => {
        const open = () => {
          const w = window.open("about:blank");
          window.result = w ? "opened" : "blocked";
          w?.close();
        };
        if (delay) setTimeout(open, delay);
        else open();
      };
    }, ms);
    await page.click("#b");
    await page.waitForFunction(() => window.result, undefined, { timeout: 15_000 });
    row.push(`${ms} ms ${await page.evaluate(() => window.result)}`);
  }
  console.log(name, browser.version(), "|", row.join(", "));
  await browser.close();
}
