// Compiles byow-check into one file, check/dist/run.mjs, so it runs from an install with nothing to build.
// The bundle carries the protocol parser and the verifier from ../src, xrpl.js (the checker verifies the
// sign-in proof itself, so a plain `npx` run needs no peer dependency) and the harness pages. Only
// playwright-core stays outside: it is this package's dependency, and the browsers it launches live in the
// user's own cache. Building needs esbuild and xrpl from the repo's root (`npm ci` there).
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, "package.json"), "utf8"));
fs.rmSync(path.join(here, "dist"), { recursive: true, force: true });

await build({
  entryPoints: [path.join(here, "run.ts")],
  outfile: path.join(here, "dist/run.mjs"),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  external: ["playwright-core"],
  loader: { ".html": "text" },
  define: { __BYOW_VERSION__: JSON.stringify(pkg.version) },
  // xrpl.js is CommonJS, and CommonJS inside an ES module needs a require.
  banner: { js: 'import { createRequire as __byowCreateRequire } from "node:module"; const require = __byowCreateRequire(import.meta.url);' },
  legalComments: "none",
  logLevel: "warning",
});
