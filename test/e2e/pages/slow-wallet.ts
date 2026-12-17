// A wallet on a bad connection, on all four kinds of chain: it signs, hands the transaction to the network, and never hears back. Its
// title says when it has got that far, so that a test can close the window right then, as an impatient person would.
import { BITCOIN_TESTNET4 } from "../../../src/bitcoin/profile.js";
import { keySigner as bitcoinSigner } from "../../../src/bitcoin/signer.js";
import { bitcoinHandlers } from "../../../src/bitcoin/wallet.js";
import { keySigner as evmSigner } from "../../../src/evm/signer.js";
import { evmHandlers } from "../../../src/evm/wallet.js";
import { encodeSeed, seedSigner as stellarSigner } from "../../../src/stellar/signer.js";
import { stellarHandlers } from "../../../src/stellar/wallet.js";
import { combine, createWalletServer, type Review } from "../../../src/wallet/index.js";
import { seedSigner as xrplSigner } from "../../../src/xrpl/signer.js";
import { xrplHandlers } from "../../../src/xrpl/wallet.js";
import { Wallet } from "xrpl";

const secret = "4c".repeat(32);
const submit = () => ((document.title = "sending"), new Promise<never>(() => {}));
const decide = () =>
  new Promise<boolean>((resolve) => {
    document.getElementById("ask")!.hidden = false;
    document.getElementById("approve")!.onclick = () => ((document.getElementById("ask")!.hidden = true), resolve(true));
  });
const review: Review = { connect: decide, sign: decide };

createWalletServer({
  info: { name: "Slow" },
  ...combine(
    xrplHandlers({ signer: xrplSigner(Wallet.fromEntropy(new Uint8Array(16).fill(0x4c)).seed!, ["xrpl:1"]), network: { fill: async () => ({ Fee: "12", Sequence: 1, LastLedgerSequence: 4_000_100, ledgerIndex: 4_000_000 }), submit }, review }),
    evmHandlers({ signer: evmSigner("0x" + secret, ["eip155:1449000"]), network: { fill: async () => ({ nonce: 0n, gas: 21_000n, maxFeePerGas: 1_400_000_000n, maxPriorityFeePerGas: 200_000_000n }), submit }, review }),
    stellarHandlers({ signer: stellarSigner(encodeSeed(new Uint8Array(32).fill(0x4c)), ["stellar:testnet"]), network: { submit }, review }),
    bitcoinHandlers({ signer: bitcoinSigner(secret, [BITCOIN_TESTNET4]), network: { coins: async () => [{ txid: "aa".repeat(32), vout: 0, value: 100_000n }], feeRate: async () => 2, transaction: async () => "", submit }, review }),
  ),
}).start();
