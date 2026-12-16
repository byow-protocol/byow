// XRP on the XRPL EVM testnet for a throwaway key: KEY=0x... node experiments/chains/run.mjs fund-xrpl-evm
// Faucet XRP on the XRP Ledger testnet, sent through the Axelar bridge's testnet gateway. The memos and the gateway's address are from
// https://docs.xrplevm.org (send and receive tokens from XRPL).
import { Client, type Payment } from "xrpl";
import { DEFAULT_RPC, keyAddress } from "../../src/evm/signer.js";

const { KEY } = process.env;
if (!KEY) throw new Error("set KEY to a throwaway private key (0x and 64 hex digits)");
const to = keyAddress(KEY);
const hex = (s: string) => Buffer.from(s, "utf8").toString("hex").toUpperCase();
const memo = (type: string, data: string) => ({ Memo: { MemoType: hex(type), MemoData: hex(data) } });

const ledger = new Client("wss://s.altnet.rippletest.net:51233");
await ledger.connect();
const { wallet } = await ledger.fundWallet();
const payment: Payment = {
  TransactionType: "Payment",
  Account: wallet.classicAddress,
  Destination: "rNrjh1KGZk2jBR3wPfAQnoidtFFYQKbQn2",
  Amount: "30000000",
  Memos: [memo("type", "interchain_transfer"), memo("destination_address", to.slice(2)), memo("destination_chain", "xrpl-evm"), memo("gas_fee_amount", "3000000")],
};
const sent = await ledger.submitAndWait(payment, { wallet, autofill: true });
console.log("sent 30 test XRP to", to, sent.result.hash);
await ledger.disconnect();

const t0 = Date.now();
while (Date.now() - t0 < 30 * 60_000) {
  const r = await fetch(DEFAULT_RPC["eip155:1449000"]!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [to, "latest"] }) });
  const { result } = (await r.json()) as { result?: string };
  if (result && BigInt(result) > 0n) {
    console.log("arrived after", Math.round((Date.now() - t0) / 1000), "seconds:", Number(BigInt(result)) / 1e18, "XRP");
    process.exit(0);
  }
  await new Promise((done) => setTimeout(done, 10_000));
}
console.log("not there after 30 minutes");
process.exit(1);
