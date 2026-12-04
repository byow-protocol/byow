import fs from "node:fs";

// build.mjs replaces __BYOW_VERSION__ with this package's version. From source (the unit tests) it is read.
declare const __BYOW_VERSION__: string;
export const VERSION: string = typeof __BYOW_VERSION__ === "string" ? __BYOW_VERSION__ : (JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }).version;
