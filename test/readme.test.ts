// The README's code is the first thing anybody copies, so it has to compile. Every ```ts block is checked against the source, with
// only the names a reader would have of their own (a button, a nonce, a signer) declared for it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const exportsMap = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).exports as Record<string, { default: string } | string>;
const paths = Object.fromEntries(Object.entries(exportsMap).flatMap(([k, v]) => (typeof v === "string" ? [] : [["byow-protocol" + k.slice(1), [v.default.replace("./dist/", "./src/").replace(/\.js$/, ".ts")]]])));

/** What the snippets leave to the reader, typed as the reader would have it: an `any` here would hide a mistake in the README. */
const READERS: Record<string, string> = {
  button: "HTMLButtonElement", input: "HTMLInputElement", list: "{ add(name: string, wallet: unknown): void }", login: "(...args: any[]) => void", nonce: "string",
  startSession: "(chain: string, address: string) => void", showQr: "(link: string) => void", ask: "(...args: any[]) => Promise<boolean>", show: "(code: string, message: string) => void", showDone: "() => void", deliver: "() => void",
  account: 'import("byow-protocol").Account', address: "string", shop: "string", chain: "string",
  to: "string", value: "bigint", hash: "string", raw: "string", rpc: "string", token: "string", amount: "bigint", memo: "string", sequence: "string", destination: "string", destinationTag: "number",
  Destination: "string", Amount: "string", DestinationTag: "number", requested: "Record<string, unknown>", txBlob: "string", walletUrl: "string", info: "{ name: string; chains: string[] }",
  xrplSigner: 'import("byow-protocol/xrpl/wallet").XrplSigner', xrplNetwork: 'import("byow-protocol/xrpl/wallet").XrplNetwork', evmSigner: 'import("byow-protocol/evm/wallet").EvmSigner', evmNetwork: 'import("byow-protocol/evm/wallet").EvmNetwork',
  review: 'import("byow-protocol/wallet").Review', profiles: 'import("byow-protocol").Profile[]', wallet: 'import("byow-protocol").ByowWallet', http: 'typeof import("node:http")',
  viemChain: 'import("viem").Chain', createWalletClient: 'typeof import("viem").createWalletClient', custom: 'typeof import("viem").custom', BrowserProvider: 'typeof import("ethers").BrowserProvider', injected: 'typeof import("@wagmi/core").injected',
};
/** Names a later snippet uses from an import shown in an earlier one. */
const SHOWN_BEFORE: Record<string, string> = {
  ByowWallet: "byow-protocol", combine: "byow-protocol/wallet", evmVerified: "byow-protocol/evm/verify", tokenTransfer: "byow-protocol/evm", buildPayment: "byow-protocol/stellar", BITCOIN: "byow-protocol/bitcoin",
};

it("every TypeScript block in the README compiles", () => {
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  const blocks = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!);
  expect(blocks.length).toBeGreaterThan(8);

  const files = new Map<string, string>();
  blocks.forEach((code, i) => {
    const own = (name: string) => new RegExp(`(?:const|let|function)\\s+${name}\\b|import[^;]*\\b${name}\\b[^;]*from`).test(code);
    const used = (name: string) => new RegExp(`\\b${name}\\b`).test(code);
    const prelude = [
      ...Object.entries(SHOWN_BEFORE).flatMap(([name, from]) => (used(name) && !own(name) ? [`import { ${name} } from "${from}";`] : [])),
      ...Object.entries(READERS).flatMap(([name, type]) => (used(name) && !own(name) ? [`declare const ${name}: ${type};`] : [])),
    ].join(" ");
    files.set(path.join(root, `readme-block-${i + 1}.ts`), `${prelude} export {};\n${code}`); // one line, so that line numbers are the block's plus one
  });

  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, lib: ["lib.es2022.d.ts", "lib.dom.d.ts"], strict: true, noEmit: true, skipLibCheck: true, types: ["node"], paths, baseUrl: root };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (f) => files.has(f) || fileExists(f);
  host.readFile = (f) => files.get(f) ?? readFile(f);
  host.getSourceFile = (f, ...rest) => (files.has(f) ? ts.createSourceFile(f, files.get(f)!, options.target!) : getSourceFile(f, ...rest));
  const program = ts.createProgram([...files.keys()], options, host);
  const problems = ts.getPreEmitDiagnostics(program).map((d) => {
    const at = d.file && d.start !== undefined ? `${path.basename(d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start).line}` : "";
    return `${at} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
  });
  expect(problems).toEqual([]);
}, 60_000);
