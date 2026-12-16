// A wallet that does everything right until it is asked to sign: the sign-in is good, and then one method answers with nonsense, one
// breaks, and one signs something a little different from what it was asked for. Kept as a negative example for byow-check.
import { evmHandlers } from "../../../src/evm/wallet.js";
import { keySigner } from "../../../src/evm/signer.js";
import { createWalletServer, type Handler } from "../../../src/wallet/index.js";

const CHAIN = "eip155:1449000";
const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
const decide = () =>
  new Promise<boolean>((resolve) => {
    for (const id of ["approve", "reject"]) {
      button(id).hidden = false;
      button(id).onclick = () => resolve(id === "approve");
    }
  });
const good = evmHandlers({
  signer: keySigner("0x" + "11".repeat(32), [CHAIN]),
  network: { fill: async () => ({ nonce: 7n, gas: 21_000n, maxFeePerGas: 9n, maxPriorityFeePerGas: 1n }) },
  review: { connect: decide, sign: decide },
});
const handlers: Record<string, Handler> = {
  ...good.handlers,
  personal_sign: async (params, ctx) => ((await good.handlers.personal_sign!(params, ctx)), "nonsense"),
  eth_signTypedData_v4: async (params, ctx) => {
    await good.handlers.eth_signTypedData_v4!(params, ctx);
    throw new Error("the signer is broken");
  },
  eth_sendTransaction: (params, ctx) => good.handlers.eth_sendTransaction!({ ...params, tx: { ...(params.tx as object), value: "0x1" } }, ctx),
};
createWalletServer({ info: { name: "Nonsense", chains: [CHAIN] }, handlers, transactions: good.transactions }).start();
