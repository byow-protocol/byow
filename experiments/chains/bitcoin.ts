// Bitcoin Core judges what the kit signs, on a private regtest chain. BITCOIND=<path to bitcoind> node experiments/chains/run.mjs bitcoin
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TEST_NETWORK, Transaction } from "@scure/btc-signer";
import { toBase64 } from "../../src/base64.js";
import { parseAddress } from "../../src/bitcoin/address.js";
import { keySigner, type AddressKind } from "../../src/bitcoin/signer.js";
import { bitcoinVerified } from "../../src/bitcoin/verify.js";
import { bitcoinHandlers, type BitcoinNetwork } from "../../src/bitcoin/wallet.js";
import { ByowWallet, newChallenge, verifyAccount } from "../../src/index.js";
import { createWalletCore } from "../../src/wallet/index.js";
import { direct } from "../../test/support/evm.js";

const bitcoind = process.env.BITCOIND;
if (!bitcoind) throw new Error("set BITCOIND to the path of a bitcoind (https://bitcoincore.org/en/download)");
const data = fs.mkdtempSync(path.join(os.tmpdir(), "byow-regtest-"));
const PORT = 18999;
const node = spawn(bitcoind, ["-regtest", `-datadir=${data}`, "-listen=0", "-txindex=1", "-fallbackfee=0.00002", `-rpcport=${PORT}`, "-rpcuser=u", "-rpcpassword=p", "-printtoconsole=0"], { stdio: "ignore" });
process.on("exit", () => (node.kill(), fs.rmSync(data, { recursive: true, force: true })));
const rpc = async (method: string, params: unknown[] = []): Promise<any> => {
  const r = await fetch(`http://127.0.0.1:${PORT}/`, { method: "POST", headers: { authorization: "Basic " + btoa("u:p") }, body: JSON.stringify({ jsonrpc: "1.0", id: 1, method, params }) });
  const b = (await r.json()) as any;
  if (b.error) throw new Error(`${method}: ${b.error.message}`);
  return b.result;
};
for (let i = 0; ; i++) {
  try {
    await rpc("getblockchaininfo");
    break;
  } catch (e) {
    if (i > 60) throw e;
    await new Promise((done) => setTimeout(done, 500));
  }
}

const CHAIN = "bip122:" + (await rpc("getblockhash", [0])).slice(0, 32);
console.log((await rpc("getnetworkinfo")).subversion, CHAIN);
await rpc("createwallet", ["miner"]);
const mine = async (n: number) => rpc("generatetoaddress", [n, await rpc("getnewaddress")]);
await mine(110);

const network: BitcoinNetwork = {
  coins: async (_chain, address) => (await rpc("scantxoutset", ["start", [`addr(${address})`]])).unspents.map((u: any) => ({ txid: u.txid, vout: u.vout, value: BigInt(Math.round(u.amount * 1e8)) })),
  feeRate: async () => 3,
  transaction: async (_chain, txid) => rpc("getrawtransaction", [txid]),
  submit: async (_chain, tx) => ({ accepted: typeof (await rpc("sendrawtransaction", [tx])) === "string" }),
};
const SITE = "https://site.example";
const KEYS = ["4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318", "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"]; // published, worth nothing
const wallet = (kind: AddressKind, key = KEYS[0]!) => createWalletCore({ info: { name: "Regtest", chains: [CHAIN] }, ...bitcoinHandlers({ signer: keySigner(key, [CHAIN], kind), network, review: { connect: async () => true, sign: async () => true } }) });
const profiles = [bitcoinVerified({ origin: SITE })];
const site = (core: ReturnType<typeof wallet>) => new ByowWallet(direct(core, SITE), { profiles });

for (const kind of ["segwit", "taproot", "nested"] as const) {
  const challenge = newChallenge();
  const a = await site(wallet(kind)).connect({ chains: [CHAIN], challenge });
  const signedIn = (await verifyAccount(a, { profiles, chains: [CHAIN], challenge })).ok;
  for (const btc of [0.001, 0.0007, 0.0004]) await rpc("sendtoaddress", [a.address, btc]);
  await mine(1);
  const shop = await rpc("getnewaddress");
  const r = await site(wallet(kind)).request("bip122_sendTransfer", { chain: CHAIN, recipients: [{ address: shop, amount: 150_000n }, { address: shop, amount: 1_234n }] });
  const { fees, vsize } = await rpc("getmempoolentry", [r.txid]);
  await mine(1);
  const tx = await rpc("getrawtransaction", [r.txid, true]);
  console.log(`${kind}: sign-in ${signedIn}, two payments from ${tx.vin.length} coins, fee ${Math.round(fees.base * 1e8)} sat for ${vsize} vB, confirmations ${tx.confirmations}`);
}

// One transaction, two people: a taproot coin of one and a segwit coin of the other, put together by the site.
const [one, two] = [wallet("taproot"), wallet("segwit", KEYS[1])];
const [a, b] = [(await site(one).connect({ chains: [CHAIN] })).address, (await site(two).connect({ chains: [CHAIN] })).address];
const tx = new Transaction();
for (const [address, sats] of [[a, 200_000n], [b, 300_000n]] as const) {
  await rpc("sendtoaddress", [address, Number(sats) / 1e8]);
  await mine(1);
  const coin = (await network.coins(CHAIN, address)).find((c) => c.value === sats)!;
  tx.addInput({ txid: coin.txid, index: coin.vout, witnessUtxo: { script: parseAddress(address, CHAIN)!.script, amount: sats } });
}
tx.addOutputAddress(await rpc("getnewaddress"), 499_000n, { ...TEST_NETWORK, bech32: "bcrt" });
const first = await site(one).request("bip122_signPsbt", { chain: CHAIN, psbt: toBase64(tx.toPSBT()), account: a });
const second = await site(two).request("bip122_signPsbt", { chain: CHAIN, psbt: first.psbt, account: b, submit: false });
const verdict = async (raw: string) => {
  const r = (await rpc("testmempoolaccept", [[raw]]))[0];
  return r.allowed ? "allowed" : `refused: ${r["reject-reason"]}`;
};
console.log("two people's PSBT: finished after the first", first.tx !== undefined, "after the second", second.tx !== undefined, "| Core:", await verdict(second.tx!));
// The control: the same transaction with one bit of a signature changed has to be refused, for the signature.
const done = Transaction.fromRaw(Buffer.from(second.tx!, "hex"), { allowUnknownInputs: true });
for (const [i, whose] of ["the taproot", "the segwit"].entries()) {
  const signature = Buffer.from(done.getInput(i).finalScriptWitness![0]!).toString("hex");
  const bent = second.tx!.replace(signature, signature.slice(0, 60) + (signature[60] === "0" ? "1" : "0") + signature.slice(61));
  console.log(`one bit of ${whose} signature changed:`, await verdict(bent));
}
await rpc("sendrawtransaction", [second.tx]);
await mine(1);
console.log("mined, confirmations", (await rpc("getrawtransaction", [second.txid, true])).confirmations);
await rpc("stop");
process.exit(0);
