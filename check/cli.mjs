#!/usr/bin/env node
// byow-check's entry point. The checker itself is compiled into ./dist/run.mjs when the package is built
// (npm run build in this directory; npm pack does it), so this file only loads it and carries the exit code out.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const run = new URL("./dist/run.mjs", import.meta.url);
if (!existsSync(fileURLToPath(run))) {
  process.stderr.write("byow-check: this checkout has not been built. Run `npm run build:check` at the repo root (or `npm run check -- <url>`).\n");
  process.exit(5);
}
const { main } = await import(run.href);
const code = await main(process.argv.slice(2));
// Let what was written reach a pipe before the process goes: a browser may still hold the event loop open.
process.stderr.write("", () => process.stdout.write("", () => process.exit(code)));
