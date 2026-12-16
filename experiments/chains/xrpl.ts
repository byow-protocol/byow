// The XRP Ledger testnet: sign in with the account's keys read from the ledger, pay an invoice, and have the ledger say so.
// node experiments/chains/run.mjs xrpl
import { Client, Wallet } from "xrpl";
import { ByowWallet, newChallenge, verifyAccount } from "../../src/index.js";
import { createWalletCore } from "../../src/wallet/index.js";
import { seedSigner } from "../../src/xrpl/signer.js";
import { checkPayment, checkSignedPayment, ledger, xrplVerified } from "../../src/xrpl/verify.js";
import { xrplHandlers } from "../../src/xrpl/wallet.js";
import { direct } from "../../test/support/evm.js";

const CHAIN = "xrpl:1";
const SITE = "https://site.example";
const client = new Client("wss://s.altnet.rippletest.net:51233");
await client.connect();
const [payer, shop] = [(await client.fundWallet()).wallet, (await client.fundWallet()).wallet];
await client.disconnect();

const server = ledger();
const core = createWalletCore({
  info: { name: "Live", chains: [CHAIN] },
  ...xrplHandlers({
    signer: seedSigner(payer.seed!, [CHAIN]),
    network: {
      async fill(chain, address) {
        const [root, index] = [(await server.accountRoot(address, chain)) as unknown as { Sequence: number }, await server.validatedIndex(chain)];
        return { Fee: "12", Sequence: root.Sequence, LastLedgerSequence: index + 20, ledgerIndex: index };
      },
    },
    review: { connect: async () => true, sign: async (v) => (console.log("the user reads:", v.rows.map((r) => `${r.label}: ${r.value}`).join(" | "), `| Fee: ${v.fee}`), true) },
  }),
});
const profiles = [xrplVerified({ origin: SITE, accountRoot: server.accountRoot })];
const site = new ByowWallet(direct(core, SITE), { profiles });

const challenge = newChallenge();
const account = await site.connect({ chains: [CHAIN], challenge });
console.log("sign-in, with the account's keys read from the ledger:", (await verifyAccount(account, { profiles, chains: [CHAIN], challenge })).ok, account.address);

const invoice = { account: account.address, destination: shop.classicAddress, amount: "2500000", destinationTag: 4242 };
const r = await site.request("xrpl_signTransaction", { chain: CHAIN, account: account.address, tx_json: { TransactionType: "Payment", Destination: invoice.destination, Amount: invoice.amount, DestinationTag: invoice.destinationTag } });
const signed = checkSignedPayment(r.tx_blob, invoice);
if (!signed.ok) throw new Error(signed.reason);
const want = { ...invoice, chain: CHAIN, lastLedgerSequence: signed.lastLedgerSequence };
console.log("before it is sent:", await checkPayment(signed.hash, want));
console.log("the site submits it:", await server.submit(r.tx_blob, CHAIN));
for (;;) {
  const paid = await checkPayment(signed.hash, want);
  if (!paid.ok && paid.pending) await new Promise((done) => setTimeout(done, 1500));
  else {
    console.log("the ledger says:", paid);
    break;
  }
}
console.log("the same hash for another tag:", (await checkPayment(signed.hash, { ...want, destinationTag: 4243 })).ok, "| submitted again:", await server.submit(r.tx_blob, CHAIN));
console.log("one that was never sent, after its last ledger:", await checkPayment("00".repeat(32), { ...want, lastLedgerSequence: 1 }));
console.log("an account nobody has funded:", await server.accountRoot(Wallet.generate().classicAddress, CHAIN));
