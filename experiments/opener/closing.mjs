// What can a wallet's window still say while it is being closed? The popup is opened the way the SDK opens it (from a same-origin
// about:blank iframe) and answers `window.opener`, across two real origins. It posts one message from each event a closing page gets.
//   node experiments/opener/closing.mjs
import http from "node:http";
import { chromium, firefox, webkit } from "playwright";

const listen = (html) =>
  new Promise((resolve) => {
    const s = http.createServer((_q, r) => void r.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html)).listen(0, "127.0.0.1", () => resolve({ url: `http://localhost:${s.address().port}/`, close: () => s.close() }));
  });

const wallet = await listen(`<!doctype html><title>wallet</title><body><button id="close" onclick="window.close()">close</button><script>
  const say = (what) => { try { opener.postMessage(what, "*"); } catch {} };
  addEventListener("beforeunload", () => say("beforeunload"));
  addEventListener("pagehide", () => say("pagehide"));
  addEventListener("unload", () => say("unload"));
  document.addEventListener("visibilitychange", () => say("visibilitychange " + document.visibilityState));
  say("ready");
</script></body>`);
const site = await listen(`<!doctype html><title>site</title><body><button id="open">open</button><script>
  const frame = document.createElement("iframe");
  frame.style.display = "none";
  document.body.append(frame);
  window.log = [];
  let popup, closedAt = 0;
  const heard = (e) => {
    if (e.origin !== ${JSON.stringify(wallet.url.slice(0, -1))}) return;
    log.push({ what: e.data, source: e.source === null ? "null" : e.source === popup ? "the popup" : "another", sawClosedFirst: closedAt ? Math.round(performance.now() - closedAt) + " ms" : "no" });
  };
  frame.contentWindow.addEventListener("message", heard);
  addEventListener("message", heard);
  document.getElementById("open").onclick = () => {
    popup = frame.contentWindow.open(${JSON.stringify(wallet.url)}, "w", "popup=yes,width=440,height=760");
    const look = setInterval(() => { if (popup.closed && !closedAt) { closedAt = performance.now(); clearInterval(look); } }, 1);
  };
  window.closeIt = () => popup.close();
</script></body>`);

const ways = {
  "by hand": (popup) => popup.close({ runBeforeUnload: true }),
  "by the wallet": (popup) => popup.click("#close").catch(() => {}),
  "by the site": (_popup, page) => page.evaluate(() => closeIt()),
};
for (const [name, type] of Object.entries({ chromium, webkit, firefox })) {
  const browser = await type.launch();
  for (const [way, close] of Object.entries(ways)) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(site.url);
    const [popup] = await Promise.all([ctx.waitForEvent("page"), page.click("#open")]);
    await page.waitForFunction(() => log.some((l) => l.what === "ready"));
    await popup.mouse.click(5, 5); // a person has touched it, as anyone approving has
    await close(popup, page);
    await page.waitForTimeout(1500);
    const log = (await page.evaluate(() => log)).filter((l) => l.what !== "ready" && l.what !== "visibilitychange visible");
    console.log(`${name.padEnd(9)} ${way.padEnd(14)} ${log.map((l) => `${l.what} (source: ${l.source}; site saw it closed first: ${l.sawClosedFirst})`).join("  |  ") || "nothing"}`);
    await ctx.close();
  }
  console.log(`${name} is ${browser.version()}`);
  await browser.close();
}
wallet.close();
site.close();
