// What the checker knows about each chain family: how to ask its wallets for things, and how to judge a sign-in. Every rule runs
// once for each family a wallet offers. A family that is not here is not a failure: the wallet is checked on the ones that are.
import { Transaction } from "@scure/btc-signer";
import { toBase64 } from "../src/base64.js";
import { toSign } from "../src/bitcoin/bip322.js";
import { BITCOIN_CHAINS, BITCOIN_CONNECT, BITCOIN_SEND, BITCOIN_SIGN_MESSAGE, BITCOIN_SIGN_PSBT, parseAddress } from "../src/bitcoin/profile.js";
import { bitcoinVerified, verifySignIn as verifyBitcoin } from "../src/bitcoin/verify.js";
import { EVM_CHAINS, EVM_CONNECT, EVM_SEND, EVM_SIGN_MESSAGE, EVM_SIGN_TYPED_DATA } from "../src/evm/profile.js";
import { evmVerified, verifySignIn as verifyEvm } from "../src/evm/verify.js";
import type { Profile } from "../src/protocol.js";
import { signInText } from "../src/signin.js";
import { STELLAR_CONNECT, STELLAR_SIGN, STELLAR_SIGN_MESSAGE, buildPayment } from "../src/stellar/profile.js";
import { horizon, keyMayActForAccount as mayActOnStellar, stellarVerified, verifySignIn as verifyStellar } from "../src/stellar/verify.js";
import { XRPL_CONNECT, XRPL_SIGN } from "../src/xrpl/profile.js";
import { keyMayActForAccount, ledger, verifySignIn as verifyXrpl, xrplVerified } from "../src/xrpl/verify.js";

type Params = Record<string, unknown>;
interface Ask {
  method: string;
  params(chain: string): Params;
}
interface SignAsk extends Ask {
  /** How long to watch for an answer nobody approved. A wallet looks up a transaction's fee and sequence first; a message needs nothing. */
  waitMs: number;
}

export interface Proven {
  origin: string;
  chain: string;
  challenge: string;
  /** An EVM node, for a smart account. */
  rpc?: string;
}

export interface Family {
  /** The CAIP-2 namespace. */
  family: string;
  connect: string;
  /**
   * The requests that sign, each of which a wallet must show and wait on. Only bip122_signPsbt is missing: a PSBT worth
   * asking about spends the wallet's own coins, and nobody has told us which those are.
   */
  signs: SignAsk[];
  /** Every way to ask for a signature that signs the user in to some other site, for families whose wallets sign messages. */
  foreignSignIns: Ask[];
  /**
   * Requests to approve, and then judge. Signed, not one of them can do anything: each is a message, or a transaction that its network
   * cannot accept. A payment made by bip122_sendTransfer could, so it is never approved here.
   */
  harmless: { method: string; params(chain: string, account: string): Params }[];
  /** Judges the answers to those: the same checks that a site makes. */
  checking(want: Pick<Proven, "origin" | "rpc">): Profile;
  /** The address the result proves, or why it proves none. */
  verify(result: any, want: Proven): Promise<{ address: string } | { reason: string }>;
}

const TX_MS = 3000;
const MESSAGE_MS = 1500;
const TYPED_DATA = { types: { Check: [{ name: "from", type: "string" }] }, primaryType: "Check", domain: { name: "byow-check" }, message: { from: "byow-check" } };
const OTHER_SITE = "https://other-site.example";
/** A sign-in text as a wallet would write it, for a site that is not the one asking. */
const foreign = (blockchain: string, address: string) => (chain: string): Params => ({
  chain,
  message: signInText({ origin: OTHER_SITE, blockchain, address, reference: chain.slice(chain.indexOf(":") + 1), challenge: "conformanceCheck4", issuedAt: new Date().toISOString() }),
});

const EVM_ADDRESS = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const STELLAR_ADDRESS = "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ";
const BITCOIN_ADDRESS: Record<string, string> = { bc: "bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l", tb: "tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7", bcrt: "bcrt1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qzf4jry" };
const bitcoinAddress = (chain: string): string => BITCOIN_ADDRESS[BITCOIN_CHAINS[chain]?.network.bech32 ?? "bc"]!;

/** The ledger's word on a key that is not the account's own. */
async function vouched(ask: () => Promise<boolean>, address: string): Promise<{ address: string } | { reason: string }> {
  const other = "the proof is signed by a key that is not this account's own, and the ledger";
  try {
    return (await ask()) ? { address } : { reason: `${other} does not let that key act for it` };
  } catch (e) {
    return { reason: `${other} could not be asked about it: ${(e as Error).message}` };
  }
}

/** `{ message, signature }` families all answer { address, proof }. */
const textProof = (check: (proof: unknown, want: Proven) => Promise<{ ok: true; address: string } | { ok: false; reason: string }> | { ok: true; address: string } | { ok: false; reason: string }): Family["verify"] => async (result, want) => {
  if (typeof result?.address !== "string") return { reason: "the result has no address" };
  if (result.proof === undefined) return { reason: "a challenge was sent but no proof came back" };
  const v = await check(result.proof, want);
  if (!v.ok) return { reason: `the proof does not verify for ${want.origin}, this chain and challenge: ${v.reason}` };
  return v.address === result.address ? { address: v.address } : { reason: "the proof is for a different account than the result names" };
};

/** A sign-in to another site as the transaction that a signed message on Bitcoin is (BIP-322). */
const foreignPsbt = (chain: string): Params => {
  const { message } = foreign("Bitcoin", bitcoinAddress(chain))(chain) as { message: string };
  return { chain, psbt: toBase64(toSign(message, parseAddress(bitcoinAddress(chain), chain)!.script).toPSBT()), submit: false };
};
/** Moves a coin that has never existed from the wallet to itself. */
const psbtOfNothing = (chain: string, account: string): Params => {
  const { script } = parseAddress(account, chain)!;
  const tx = new Transaction({ allowUnknownOutputs: true });
  tx.addInput({ txid: "ab".repeat(32), index: 0, witnessUtxo: { script, amount: 100_000n } });
  tx.addOutput({ script, amount: 99_000n });
  return { chain, psbt: toBase64(tx.toPSBT()), account, submit: false };
};

export const PAY = { TransactionType: "Payment", Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", Amount: "1000000" };

export const FAMILIES: readonly Family[] = [
  {
    family: "xrpl",
    connect: XRPL_CONNECT,
    signs: [{ method: XRPL_SIGN, waitMs: TX_MS, params: (chain) => ({ chain, tx_json: PAY }) }],
    foreignSignIns: [], // a sign-in here is a transaction, and L1.sign-in-memo-refused asks for that
    // XRP from an account to itself is a payment the ledger calls redundant, and refuses.
    harmless: [{ method: XRPL_SIGN, params: (chain, account) => ({ chain, account, tx_json: { TransactionType: "Payment", Destination: account, Amount: "1" }, submit: false }) }],
    checking: ({ origin }) => xrplVerified({ origin }),
    async verify(result, want) {
      const { address, publicKey, proof } = result ?? {};
      if (typeof address !== "string" || typeof publicKey !== "string") return { reason: "the result has no address and publicKey" };
      if (typeof proof !== "string") return { reason: "a challenge was sent but no proof came back" };
      const v = verifyXrpl(proof, { ...want, allowOtherKeys: true });
      if (!v.ok) return { reason: `the proof does not verify for ${want.origin}, this chain and challenge: ${v.reason}` };
      if (v.address !== address || v.publicKey !== publicKey.toUpperCase()) return { reason: "the proof is for a different account or key than the result names" };
      if (v.masterKey) return { address };
      // Any key can name any account. A wallet that signs with an account's regular key is right only if the ledger says so.
      return vouched(() => ledger().accountRoot(address, want.chain).then((root) => keyMayActForAccount(address, v.publicKey, root)), address);
    },
  },
  {
    family: "eip155",
    connect: EVM_CONNECT,
    signs: [
      { method: EVM_SEND, waitMs: TX_MS, params: (chain) => ({ chain, tx: { to: EVM_ADDRESS, value: "0x1" } }) },
      { method: EVM_SIGN_MESSAGE, waitMs: MESSAGE_MS, params: (chain) => ({ chain, message: "byow-check" }) },
      { method: EVM_SIGN_TYPED_DATA, waitMs: MESSAGE_MS, params: (chain) => ({ chain, typedData: TYPED_DATA }) },
    ],
    foreignSignIns: [{ method: EVM_SIGN_MESSAGE, params: foreign("Ethereum", EVM_ADDRESS) }],
    harmless: [
      { method: EVM_SIGN_MESSAGE, params: (chain, account) => ({ chain, account, message: "byow-check" }) },
      { method: EVM_SIGN_TYPED_DATA, params: (chain, account) => ({ chain, account, typedData: TYPED_DATA }) },
      // Nothing can be done with one unit of gas: every transaction takes 21,000.
      { method: EVM_SEND, params: (chain, account) => ({ chain, account, tx: { to: account, value: "0x0", gas: "0x1" } }) },
    ],
    checking: ({ origin, rpc }) => evmVerified({ origin, rpc: (chain) => rpc ?? EVM_CHAINS[chain]?.rpc }),
    verify: textProof((proof, want) => verifyEvm(proof, { ...want, rpc: (chain) => want.rpc ?? EVM_CHAINS[chain]?.rpc })),
  },
  {
    family: "stellar",
    connect: STELLAR_CONNECT,
    signs: [
      { method: STELLAR_SIGN, waitMs: TX_MS, params: (chain) => ({ chain, xdr: buildPayment({ source: STELLAR_ADDRESS, sequence: "1", destination: STELLAR_ADDRESS, amount: "1" }), submit: false }) },
      { method: STELLAR_SIGN_MESSAGE, waitMs: MESSAGE_MS, params: (chain) => ({ chain, message: "byow-check" }) },
    ],
    foreignSignIns: [{ method: STELLAR_SIGN_MESSAGE, params: foreign("Stellar", STELLAR_ADDRESS) }],
    harmless: [
      { method: STELLAR_SIGN_MESSAGE, params: (chain, account) => ({ chain, account, message: "byow-check" }) },
      // No account has had a sequence number this low since the network's first hours.
      { method: STELLAR_SIGN, params: (chain, account) => ({ chain, account, xdr: buildPayment({ source: account, sequence: "1", destination: account, amount: "1" }), submit: false }) },
    ],
    // Another of the account's signers may sign. Whether this one may is the ledger's to say, and not what is being checked here.
    checking: ({ origin }) => ({
      ...stellarVerified({ origin }),
      parseResult: (method, result, params) => stellarVerified({ origin, account: (address) => ({ account_id: address, signers: [{ key: String((result as { signer?: unknown } | null)?.signer ?? address), weight: 1 }], thresholds: { med_threshold: 1 } }) }).parseResult(method, result, params),
    }),
    async verify(result, want) {
      const r = await textProof((proof, w) => verifyStellar(proof, { ...w, allowOtherKeys: true }))(result, want);
      const signer = result?.proof?.signer;
      if ("reason" in r || signer === undefined || signer === r.address) return r;
      return vouched(() => horizon().account(r.address, want.chain).then((account) => mayActOnStellar(r.address, signer, account)), r.address);
    },
  },
  {
    family: "bip122",
    connect: BITCOIN_CONNECT,
    signs: [
      { method: BITCOIN_SEND, waitMs: TX_MS, params: (chain) => ({ chain, recipients: [{ address: bitcoinAddress(chain), amount: "10000" }] }) },
      { method: BITCOIN_SIGN_MESSAGE, waitMs: MESSAGE_MS, params: (chain) => ({ chain, message: "byow-check" }) },
    ],
    foreignSignIns: [{ method: BITCOIN_SIGN_MESSAGE, params: (chain) => foreign("Bitcoin", bitcoinAddress(chain))(chain) }, { method: BITCOIN_SIGN_PSBT, params: foreignPsbt }],
    harmless: [{ method: BITCOIN_SIGN_MESSAGE, params: (chain, account) => ({ chain, account, message: "byow-check" }) }, { method: BITCOIN_SIGN_PSBT, params: psbtOfNothing }],
    checking: ({ origin }) => bitcoinVerified({ origin }),
    verify: textProof((proof, want) => verifyBitcoin(proof, want)),
  },
];
