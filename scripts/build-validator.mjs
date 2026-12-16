// Compiles contracts/SignatureValidator.sol into src/evm/validator.ts. The compiler is not a dependency of this repo:
//   npm i --no-save --ignore-scripts solc@0.8.28 && node scripts/build-validator.mjs [--check]
// --check compiles and compares without writing, so that anyone can confirm the bytes came from the source.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// SOLC lets the compiler live outside this checkout.
const solc = createRequire(process.env.SOLC ? path.join(path.resolve(process.env.SOLC), "x.js") : import.meta.url)("solc");
const file = "SignatureValidator.sol";
const out = JSON.parse(
  solc.compile(
    JSON.stringify({
      language: "Solidity",
      sources: { [file]: { content: fs.readFileSync(path.join(root, "contracts", file), "utf8") } },
      // paris: no PUSH0, so it runs on chains that have not had the Shanghai upgrade.
      settings: { evmVersion: "paris", optimizer: { enabled: true, runs: 1 }, metadata: { appendCBOR: false, bytecodeHash: "none" }, outputSelection: { "*": { "*": ["evm.bytecode.object"] } } },
    }),
  ),
);
const errors = (out.errors ?? []).filter((e) => e.severity === "error");
if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
const code = "0x" + out.contracts[file].SignatureValidator.evm.bytecode.object;
const target = path.join(root, "src/evm/validator.ts");
const text = `// Generated from contracts/SignatureValidator.sol (CC0) by scripts/build-validator.mjs, solc ${solc.version().split("+")[0]}. Do not edit.\nexport const SIGNATURE_VALIDATOR =\n  "${code}";\n`;
if (process.argv.includes("--check")) {
  const same = fs.readFileSync(target, "utf8") === text;
  console.log(same ? "src/evm/validator.ts matches the source" : "src/evm/validator.ts does NOT match the source");
  process.exit(same ? 0 : 1);
}
fs.writeFileSync(target, text);
console.log(`src/evm/validator.ts: ${code.length / 2 - 1} bytes`);
