// node experiments/chains/run.mjs <script> [args]: evm, smart-accounts, fund-xrpl-evm, stellar, bitcoin, xrpl. What each one did is in RESULTS.md.
// Test networks and throwaway keys only.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const [name, ...args] = process.argv.slice(2);
if (!name || !fs.existsSync(path.join(here, `${name}.ts`))) {
  console.error("which one? evm, smart-accounts, fund-xrpl-evm, stellar, bitcoin or xrpl");
  process.exit(2);
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "byow-chains-"));
const outfile = path.join(dir, `${name}.mjs`);
const banner = { js: 'import { createRequire as cr } from "node:module"; const require = cr(import.meta.url);' };
await build({ entryPoints: [path.join(here, `${name}.ts`)], outfile, bundle: true, platform: "node", format: "esm", target: "node20", logLevel: "warning", banner });
const { status } = spawnSync(process.execPath, [outfile, ...args], { stdio: "inherit" });
fs.rmSync(dir, { recursive: true, force: true });
process.exit(status ?? 1);
