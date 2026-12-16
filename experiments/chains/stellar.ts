// Stellar's testnet: sign in, pay an invoice, check it, and ask the ledger. node experiments/chains/run.mjs stellar
import { ByowWallet, newChallenge, verifyAccount } from "../../src/index.js";
import { buildPayment } from "../../src/stellar/profile.js";
import { encodeSeed, horizon, seedSigner } from "../../src/stellar/signer.js";
import { checkPayment, checkSignedPayment, stellarVerified } from "../../src/stellar/verify.js";
import { stellarHandlers } from "../../src/stellar/wallet.js";
import { createWalletCore } from "../../src/wallet/index.js";
import { direct } from "../../test/support/evm.js";

const CHAIN = "stellar:testnet";
const SITE = "https://site.example";
const fresh = () => seedSigner(encodeSeed(crypto.getRandomValues(new Uint8Array(32))));
const addressOf = async (s: ReturnType<typeof fresh>) => (await s.getAccount(CHAIN)).address;
const payer = fresh();
const [me, shop] = [await addressOf(payer), await addressOf(fresh())];
for (const a of [me, shop]) if (!(await fetch(`https://friendbot.stellar.org/?addr=${a}`)).ok) throw new Error("the faucet did not answer");

const ledger = horizon();
const balance = async (a: string) => ((await ledger.account(a, CHAIN)) as unknown as { balances: { balance: string }[] }).balances[0]!.balance;
const core = createWalletCore({ info: { name: "Live", chains: [CHAIN] }, ...stellarHandlers({ signer: payer, network: ledger, review: { connect: async () => true, sign: async (v) => (console.log("the user reads:", v.rows.map((r) => `${r.label}: ${r.value}`).join(" | ")), true) } }) });
const profiles = [stellarVerified({ origin: SITE, account: (a, c) => ledger.account(a, c) })];
const site = new ByowWallet(direct(core, SITE), { profiles });

const challenge = newChallenge();
const account = await site.connect({ chains: [CHAIN], challenge });
console.log("sign-in, with the account's signers read from the ledger:", (await verifyAccount(account, { profiles, chains: [CHAIN], challenge })).ok, me);

const invoice = { destination: shop, amount: "12.5", memo: "invoice 42" };
const before = await balance(shop);
const xdr = buildPayment({ source: me, sequence: (await ledger.account(me, CHAIN))!.sequence, ...invoice });
const r = await site.request("stellar_signTransaction", { chain: CHAIN, xdr, account: me });
console.log("paid:", r.hash, "submitted", r.submitted, "| the invoice check:", checkSignedPayment(r.xdr, { chain: CHAIN, account: me, ...invoice }).ok);
const tx = (await (await fetch(`https://horizon-testnet.stellar.org/transactions/${r.hash}`)).json()) as any;
console.log("the ledger says:", { successful: tx.successful, ledger: tx.ledger, memo: tx.memo, fee_charged: tx.fee_charged }, "| the shop had", before, "and has", await balance(shop));
const paid = { chain: CHAIN, account: me, ...invoice };
console.log("checkPayment:", await checkPayment(r.hash, paid), "| for another amount:", (await checkPayment(r.hash, { ...paid, amount: "12.4" })).ok, "| a hash nobody has sent:", await checkPayment("00".repeat(32), paid));
console.log("submitted again:", await ledger.submit(CHAIN, r.xdr), "| the shop still has", await balance(shop));
console.log("an account nobody has funded:", await ledger.account(await addressOf(fresh()), CHAIN));
