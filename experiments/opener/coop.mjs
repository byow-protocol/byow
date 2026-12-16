// Which Cross-Origin-Opener-Policy values cut a wallet off from the site that opened it? node experiments/opener/coop.mjs
// The site opens the wallet the way the SDK does, from a same-origin iframe. The wallet posts one message to its opener.
import http from "node:http";
import { chromium, firefox, webkit } from "playwright";

const listen = (handler) => new Promise((ok) => {
  const s = http.createServer(handler);
  s.listen(0, "127.0.0.1", () => ok(s.address().port));
});
const page = (html) => (req, res) => {
  const coop = new URL(req.url, "http://x").searchParams.get("coop");
  res.writeHead(200, { "content-type": "text/html", ...(coop ? { "cross-origin-opener-policy": coop } : {}) }).end(html);
};
const site = await listen(page(`<button id="go">go</button><iframe></iframe><script>
  let heard = false;
  const frame = document.querySelector("iframe").contentWindow;
  for (const w of [window, frame]) w.addEventListener("message", (e) => (heard ||= e.data === "hi"));
  document.getElementById("go").onclick = () => void frame.open(new URLSearchParams(location.search).get("wallet"), "w", "popup");
</script>`));
const wallet = await listen(page(`<script>opener?.postMessage("hi", "*")</script>`));

const VALUES = ["", "unsafe-none", "same-origin-allow-popups", "noopener-allow-popups", "same-origin"];
for (const [name, engine] of Object.entries({ chromium, webkit, firefox })) {
  const browser = await engine.launch();
  for (const who of ["wallet", "site"]) {
    const row = [];
    for (const coop of VALUES) {
      const p = await (await browser.newContext()).newPage();
      const query = (on) => (on && coop ? `coop=${coop}` : "");
      await p.goto(`http://localhost:${site}/?${query(who === "site")}&wallet=${encodeURIComponent(`http://127.0.0.1:${wallet}/?${query(who === "wallet")}`)}`);
      await p.click("#go");
      await p.waitForTimeout(700);
      row.push(`${coop || "(none)"} ${(await p.evaluate("heard")) ? "heard" : "CUT OFF"}`);
      await p.context().close();
    }
    console.log(`${name} ${browser.version()}, sent by the ${who}: ${row.join(", ")}`);
  }
  await browser.close();
}
process.exit(0);
