import fs from "node:fs";
import { defineConfig } from "vitest/config";
export default defineConfig({
  // byow-check inlines its two HTML pages as text when it is built (check/build.mjs). The in-process
  // tests import it from source, so give them the same.
  plugins: [{ name: "html-as-text", enforce: "pre", load: (id) => (id.endsWith(".html") ? `export default ${JSON.stringify(fs.readFileSync(id, "utf8"))};` : null) }],
  test: { include: ["test/e2e/**/*.e2e.ts"], environment: "node", testTimeout: 300_000, hookTimeout: 90_000, fileParallelism: false },
});
