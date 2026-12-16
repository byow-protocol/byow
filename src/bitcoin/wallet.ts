// Bitcoin handlers for the wallet kit. A wallet author supplies a signer (where the key lives), a network (which coins the
// address has, what fees are, and submission), and the review screen. For addresses held by one key: native segwit, taproot, and
// segwit inside P2SH. Optional peer dependency: @scure/btc-signer.
//
// The network adapter is untrusted: what it says about coins is bounded, what it gives is spent only to the recipients the user
// saw and back to the user, and a signature over a coin it described wrongly is one the network refuses.

import { RawWitness, Script, SigHash, Transaction, selectUTXO } from "@scure/btc-signer";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { toBase64 } from "../base64.js";
import { ByowError } from "../protocol.js";
import { assertOwnSignIn, signInText } from "../signin.js";
import type { HandlerSet } from "../wallet/combine.js";
import { assertWanted, type Handler, type HandlerContext } from "../wallet/core.js";
import { messageRows, type Review, type Row } from "../wallet/review.js";
import { BITCOIN_CHAINS, fromHex, parseAddress, sameBytes, scriptAddress, toHex, type ParsedAddress } from "./address.js";
import { ecdsaValid, fullSignature, hash160, schnorrValid, segwitHash, simpleSignature, taprootHash, toSign, verifyMessage } from "./bip322.js";
import {
  BITCOIN_ACCOUNT_NAME,
  BITCOIN_CONNECT,
  BITCOIN_FAMILY,
  BITCOIN_SEND,
  BITCOIN_SIGN_MESSAGE,
  BITCOIN_SIGN_PSBT,
  readPsbt,
  validateConnectParams,
  validateMessageParams,
  validatePsbtParams,
  validateSendParams,
  type BitcoinConnectResult,
  type BitcoinPsbtResult,
  type BitcoinSendResult,
  type BitcoinSignatureResult,
  type Recipient,
} from "./profile.js";
import { checkSignedTransfer, keyMatches, spent } from "./verify.js";

/** What the 32 bytes are, for a signer that shows or rebuilds them itself (a hardware device). */
export type BitcoinSigning = { kind: "message"; chain: string; message: string } | { kind: "transaction"; chain: string; /** The PSBT being signed, base64. */ psbt: string; /** Which of its inputs this is for. */ input: number };

export interface BitcoinSigner {
  /** CAIP-2 chains this signer will act on. BITCOIN, BITCOIN_TESTNET4 and BITCOIN_SIGNET are their names. */
  chains: string[];
  /** One key has a different address on each kind of network. `publicKey` is 33 bytes of hex; for taproot, before the tweak. */
  getAccount(chain: string): Promise<{ address: string; publicKey: string }>;
  /**
   * Sign 32 bytes: 64 bytes of signature (r and s). "ecdsa" for a segwit address, with the account's key; "schnorr" for a taproot
   * address, with the key after the BIP-341 tweak. The kit made the hash, and checks the answer.
   */
  sign(hash: Uint8Array, algorithm: "ecdsa" | "schnorr", what: BitcoinSigning): Promise<Uint8Array>;
}

export interface Coin {
  txid: string;
  vout: number;
  /** Satoshis. */
  value: bigint;
}
export interface BitcoinNetwork {
  /** Every unspent coin the address holds that is safe to spend. A wallet that keeps inscriptions leaves them out here. */
  coins(chain: string, address: string): Promise<Coin[]>;
  /** Satoshis per virtual byte that gets a transaction mined soon. */
  feeRate(chain: string): Promise<number>;
  /** Hand a signed transaction to the network. `accepted` is whether a node took it. Leave this out and the site submits. */
  submit?(chain: string, tx: string): Promise<{ accepted: boolean }>;
}

export interface BitcoinWalletOptions {
  signer: BitcoinSigner;
  /** Without one the wallet signs messages and PSBTs, and cannot make a payment itself. */
  network?: BitcoinNetwork;
  review: Review;
  /** Refuse a transaction that costs more than this, in satoshis. Default 200,000. */
  maxFee?: bigint;
  /** Injected for tests. */
  now?: () => number;
}

const unsupported = (why: string): never => {
  throw new ByowError("unsupported_tx", why);
};
/** Below this a coin costs more to spend than it is worth, and nodes will not pass it on. */
const DUST = 546n;

/** 12345n -> "0.00012345 BTC" */
export function formatSats(sats: bigint, chain: string): string {
  const digits = sats.toString().padStart(9, "0");
  const frac = digits.slice(-8).replace(/0+$/, "");
  return `${BigInt(digits.slice(0, -8)).toLocaleString("en-US")}${frac ? "." + frac : ""} ${BITCOIN_CHAINS[chain]?.coin ?? "BTC"}`;
}

/** What a PSBT does to the person reading: what they put in, what comes back, and where the rest goes. */
export function describePsbt(tx: Transaction, chain: string, mine: ParsedAddress): Row[] {
  if (tx.outputsLength > 20) unsupported("This wallet cannot show a transaction with so many outputs.");
  const rows: Row[] = [];
  const row = (label: string, value: string, warn?: string) => void rows.push({ label, value, ...(warn ? { warn } : {}) });
  const coins = Array.from({ length: tx.inputsLength }, (_, i) => ({ ...spent(tx, i)!, checked: !!tx.getInput(i).nonWitnessUtxo }));
  const own = coins.filter((c) => sameBytes(c.script, mine.script));
  const sum = (list: { amount: bigint }[]) => list.reduce((n, c) => n + c.amount, 0n);
  row("Action", "Sign a Bitcoin transaction");
  // A segwit signature covers the amount of its own coin only. Lies about several could add up to a fee nobody saw.
  const unproven = mine.lock.type !== "tr" && own.length > 1 && own.some((c) => !c.checked) ? "The site says what these coins are worth, and this wallet cannot check it." : undefined;
  row("You spend", own.length ? formatSats(sum(own), chain) : "Nothing", own.length ? unproven : "None of the coins in it is yours.");
  if (own.length < coins.length) row("Others spend", formatSats(sum(coins) - sum(own), chain));
  for (let i = 0; i < tx.outputsLength; i++) {
    const out = tx.getOutput(i);
    const script = out.script ?? new Uint8Array();
    if (sameBytes(script, mine.script)) {
      row("Back to you", formatSats(out.amount ?? 0n, chain));
      continue;
    }
    const address = scriptAddress(script, chain);
    if (address) row("To", address);
    else if (script[0] === 0x6a) {
      const data = Script.decode(script).filter((x): x is Uint8Array => x instanceof Uint8Array);
      for (const d of data.length ? data : [new Uint8Array()]) for (const r of messageRows(d)) row("Writes", r.value, r.warn);
      if (!out.amount) continue;
    } else row("To", `a script: ${toHex(script)}`, "This wallet cannot tell you who can spend this.");
    row("Amount", formatSats(out.amount ?? 0n, chain));
  }
  row("Network", BITCOIN_CHAINS[chain]?.name ?? chain);
  return rows;
}

interface Account extends ParsedAddress {
  key: Uint8Array;
}

/** The Bitcoin half of a wallet: `createWalletServer({ info, ...bitcoinHandlers(o) })`, or combine() it with other families. */
export function bitcoinHandlers(o: BitcoinWalletOptions): HandlerSet {
  const now = o.now ?? Date.now;
  const maxFee = o.maxFee ?? 200_000n;
  const declined = () => new ByowError("user_rejected", "The user declined.");
  const unprepared = () => new ByowError("internal", "The wallet could not prepare the transaction.");
  const who = (ctx: HandlerContext) => ({ origin: ctx.origin, originProof: ctx.originProof });
  const supported = (chain: string): void => {
    if (!o.signer.chains.includes(chain)) throw new ByowError("unsupported_chain", `${chain} is not supported by this wallet.`, { supported: o.signer.chains });
  };
  const account = async (chain: string): Promise<Account> => {
    const a = await o.signer.getAccount(chain);
    const parsed = parseAddress(a.address, chain);
    const key = fromHex(a.publicKey);
    if (!parsed || key?.length !== 33 || !keyMatches(parsed, a.publicKey, chain) || parsed.lock.type === "pkh") throw new Error("the signer's address and key do not belong together, or are of a kind this kit does not sign for");
    return { ...parsed, key };
  };
  /** The account check comes after approval: before it, a refusal would tell the site which address this wallet does not hold. */
  const assertAccount = (asked: string | undefined, a: Account) => {
    if (asked && asked !== a.address) throw new ByowError("wrong_account", "The wallet's account is not the one the site asked for.");
  };

  // Signing. Each answer is checked before it leaves: a device that signed something else is found here.
  const ecdsa = async (a: Account, hash: Uint8Array, what: BitcoinSigning): Promise<Uint8Array> => {
    const compact = await o.signer.sign(hash, "ecdsa", what);
    let s = secp256k1.Signature.fromBytes(compact);
    if (s.hasHighS()) s = new secp256k1.Signature(s.r, secp256k1.Point.Fn.ORDER - s.s); // the same signature, spelled the way the network takes it
    const signature = Uint8Array.of(...s.toBytes("der"), SigHash.ALL);
    if (!ecdsaValid(signature, hash, a.key)) throw new Error("the signer signed something else, or with another key");
    return signature;
  };
  const schnorr = async (a: Account, hash: Uint8Array, what: BitcoinSigning): Promise<Uint8Array> => {
    const signature = await o.signer.sign(hash, "schnorr", what);
    if (signature.length !== 64 || !("pubkey" in a.lock) || !schnorrValid(signature, hash, a.lock.pubkey)) throw new Error("the signer signed something else, or with another key");
    return signature;
  };
  /** For segwit inside P2SH, the script the address hides. */
  const redeem = (a: Account): Uint8Array => Uint8Array.of(0, 20, ...hash160(a.key));

  const signText = async (a: Account, chain: string, message: string): Promise<string> => {
    const tx = toSign(message, a.script);
    const what: BitcoinSigning = { kind: "message", chain, message };
    let signature: string;
    if (a.lock.type === "tr") signature = simpleSignature([await schnorr(a, taprootHash(tx, 0, [a.script], SigHash.DEFAULT, [0n]), what)]);
    else {
      const witness = [await ecdsa(a, segwitHash(tx, 0, hash160(a.key), 0n), what), a.key];
      if (a.lock.type === "wpkh") signature = simpleSignature(witness);
      else {
        tx.updateInput(0, { finalScriptSig: Uint8Array.of(22, ...redeem(a)), finalScriptWitness: RawWitness.decode(RawWitness.encode(witness)) }, true);
        signature = fullSignature(tx);
      }
    }
    const check = verifyMessage(a, message, signature); // what a site will do with it
    if (!check.ok) throw new Error(check.reason);
    return signature;
  };

  /** Sign every input that is this account's. Returns how many. */
  const signInputs = async (tx: Transaction, a: Account, chain: string): Promise<number> => {
    const coins = Array.from({ length: tx.inputsLength }, (_, i) => spent(tx, i)!);
    const psbt = toBase64(tx.toPSBT());
    let signed = 0;
    for (const [i, coin] of coins.entries()) {
      if (!sameBytes(coin.script, a.script)) continue;
      const what: BitcoinSigning = { kind: "transaction", chain, psbt, input: i };
      if (a.lock.type === "tr") {
        const sighash = tx.getInput(i).sighashType ?? SigHash.DEFAULT;
        const signature = await schnorr(a, taprootHash(tx, i, coins.map((c) => c.script), sighash, coins.map((c) => c.amount)), what);
        tx.updateInput(i, { tapKeySig: sighash === SigHash.DEFAULT ? signature : Uint8Array.of(...signature, sighash) }, true);
      } else {
        const signature = await ecdsa(a, segwitHash(tx, i, hash160(a.key), coin.amount), what);
        tx.updateInput(i, { partialSig: [[a.key, signature]], ...(a.lock.type === "sh" ? { redeemScript: redeem(a) } : {}) }, true);
      }
      signed++;
    }
    return signed;
  };

  /** The transaction as it is submitted, once every input is signed. null while somebody else's signature is missing. */
  const finished = (tx: Transaction): { tx: string; txid: string } | null => {
    try {
      const done = Transaction.fromPSBT(tx.toPSBT(), { allowUnknownInputs: true, allowUnknownOutputs: true, allowUnknownVersion: true });
      for (let i = 0; i < done.inputsLength; i++) if (!done.getInput(i).finalScriptWitness && !done.getInput(i).finalScriptSig) done.finalizeIdx(i);
      return { tx: toHex(done.extract()), txid: done.id };
    } catch {
      return null;
    }
  };
  const submit = async (chain: string, tx: string): Promise<boolean> => {
    try {
      return (await o.network!.submit!(chain, tx)).accepted === true;
    } catch {
      return false; // the site has the transaction, and submitting it again is harmless
    }
  };

  const connect: Handler = async (params, ctx): Promise<BitcoinConnectResult> => {
    const p = validateConnectParams(params);
    supported(p.chain);
    if (p.challenge !== undefined && ctx.origin === null) throw new ByowError("bad_params", "A sign-in proof needs an origin to be bound to, and this request has none.");
    const a = await account(p.chain);
    if (!(await o.review.connect({ ...who(ctx), chain: p.chain, address: a.address, ...(p.challenge === undefined ? {} : { challenge: p.challenge }) }))) throw declined();
    assertWanted(ctx, now);
    const base = { address: a.address, publicKey: toHex(a.key) };
    if (p.challenge === undefined) return base;
    // The wallet writes the origin it saw. The site never supplies it, so a proof cannot be collected for use elsewhere.
    const message = signInText({ origin: ctx.origin!, blockchain: BITCOIN_ACCOUNT_NAME, address: a.address, reference: p.chain.slice(BITCOIN_FAMILY.length + 1), challenge: p.challenge, issuedAt: new Date(now()).toISOString() });
    return { ...base, proof: { message, signature: await signText(a, p.chain, message) } };
  };

  const signMessage: Handler = async (params, ctx): Promise<BitcoinSignatureResult> => {
    const p = validateMessageParams(params);
    supported(p.chain);
    assertOwnSignIn(p.message, ctx.origin);
    const a = await account(p.chain);
    if (!(await o.review.sign({ what: "message", ...who(ctx), chain: p.chain, address: a.address, ...(p.account ? { askedAccount: p.account } : {}), rows: messageRows(new TextEncoder().encode(p.message)) }))) throw declined();
    assertWanted(ctx, now);
    assertAccount(p.account, a);
    return { address: a.address, signature: await signText(a, p.chain, p.message) };
  };

  const signPsbt: Handler = async (params, ctx): Promise<BitcoinPsbtResult> => {
    const p = validatePsbtParams(params);
    supported(p.chain);
    const tx = readPsbt(p.psbt)!;
    let left = 0n;
    for (let i = 0; i < tx.inputsLength; i++) {
      const coin = spent(tx, i);
      if (!coin) throw new ByowError("bad_params", `input ${i} does not say which coin it spends: every input needs witnessUtxo or nonWitnessUtxo`);
      left += coin.amount;
      // Anything but "this covers the whole transaction" lets it be changed after signing. Asked of every input alike: to ask it
      // only of this wallet's own would tell the site which those are.
      const { sighashType } = tx.getInput(i);
      if (sighashType !== undefined && sighashType !== SigHash.ALL && sighashType !== SigHash.DEFAULT) unsupported("This wallet signs only when its signature covers the whole transaction.");
    }
    for (let i = 0; i < tx.outputsLength; i++) left -= tx.getOutput(i).amount ?? 0n;
    if (left < 0n) throw new ByowError("bad_params", "the transaction pays out more than it takes in");
    if (left > maxFee) unsupported("The fee is above what this wallet will sign.");
    const a = await account(p.chain);
    const willSubmit = p.submit && !!o.network?.submit;
    const approved = await o.review.sign({
      what: "transaction",
      ...who(ctx),
      chain: p.chain,
      address: a.address,
      ...(p.account ? { askedAccount: p.account } : {}),
      rows: describePsbt(tx, p.chain, a),
      fee: formatSats(left, p.chain),
      submit: willSubmit,
    });
    if (!approved) throw declined();
    assertWanted(ctx, now);
    assertAccount(p.account, a);
    if ((await signInputs(tx, a, p.chain)) === 0) throw new ByowError("wrong_account", "None of the coins in this transaction is this wallet's.");
    const done = finished(tx);
    const psbt = toBase64(tx.toPSBT());
    if (!done) return { psbt, submitted: false };
    return { psbt, ...done, submitted: willSubmit ? await submit(p.chain, done.tx) : false };
  };

  /** The payment as a transaction: the recipients exactly, this account's coins, and the change back to it. */
  const compose = async (chain: string, recipients: Recipient[], a: Account): Promise<{ tx: Transaction; fee: bigint }> => {
    let coins: Coin[];
    let rate: number;
    try {
      [coins, rate] = await Promise.all([o.network!.coins(chain, a.address), o.network!.feeRate(chain)]);
    } catch {
      throw unprepared();
    }
    if (!Number.isFinite(rate) || rate < 0 || rate > 10_000 || !Array.isArray(coins)) throw unprepared();
    const extra = a.lock.type === "tr" ? { tapInternalKey: a.key.subarray(1) } : a.lock.type === "sh" ? { redeemScript: redeem(a) } : {};
    const inputs = coins
      .filter((c) => /^[0-9a-f]{64}$/.test(c.txid) && Number.isInteger(c.vout) && c.vout >= 0 && typeof c.value === "bigint" && c.value > 0n)
      .map((c) => ({ txid: c.txid, index: c.vout, witnessUtxo: { script: a.script, amount: c.value }, ...extra }));
    let picked: ReturnType<typeof selectUTXO>;
    try {
      picked = selectUTXO(inputs, recipients.map((r) => ({ address: r.address, amount: BigInt(r.amount) })), "default", { changeAddress: a.address, feePerByte: BigInt(Math.max(1, Math.ceil(rate))), bip69: true, createTx: true, network: BITCOIN_CHAINS[chain]!.network, dust: DUST });
    } catch {
      throw unprepared();
    }
    if (!picked?.tx) throw unprepared(); // not enough money. Saying so would tell the site what this account holds.
    return { tx: picked.tx, fee: picked.tx.fee };
  };

  const send: Handler = async (params, ctx): Promise<BitcoinSendResult> => {
    const p = validateSendParams(params);
    supported(p.chain);
    if (!o.network) return unsupported("This wallet signs transactions and does not make them.");
    if (p.recipients.some((r) => BigInt(r.amount) < DUST)) unsupported(`An amount under ${DUST} satoshis is one the network does not pass on.`);
    const a = await account(p.chain);
    const { tx, fee } = await compose(p.chain, p.recipients, a);
    if (fee > maxFee) unsupported("The fee is above what this wallet will sign.");
    const rows: Row[] = [{ label: "Action", value: "Send a payment" }];
    for (const r of p.recipients) rows.push({ label: "To", value: r.address }, { label: "Amount", value: formatSats(BigInt(r.amount), p.chain) });
    rows.push({ label: "Network", value: BITCOIN_CHAINS[p.chain]!.name });
    const approved = await o.review.sign({ what: "transaction", ...who(ctx), chain: p.chain, address: a.address, ...(p.account ? { askedAccount: p.account } : {}), rows, fee: formatSats(fee, p.chain), submit: !!o.network.submit });
    if (!approved) throw declined();
    assertWanted(ctx, now);
    assertAccount(p.account, a);

    // Everything that leaves goes to somebody the user saw, or back to the user.
    const allowed = [...p.recipients.map((r) => parseAddress(r.address, p.chain)!.script), a.script];
    for (let i = 0; i < tx.outputsLength; i++) if (!allowed.some((s) => sameBytes(s, tx.getOutput(i).script ?? new Uint8Array()))) throw unprepared();
    if (tx.outputsLength > p.recipients.length + 1 || (await signInputs(tx, a, p.chain)) !== tx.inputsLength) throw unprepared();
    const done = finished(tx);
    if (!done || !checkSignedTransfer(p.recipients, done.tx, { chain: p.chain }).ok) throw unprepared();
    return { txid: done.txid, tx: done.tx, submitted: o.network.submit ? await submit(p.chain, done.tx) : false };
  };

  return {
    handlers: { [BITCOIN_CONNECT]: connect, [BITCOIN_SIGN_MESSAGE]: signMessage, ...(o.network ? { [BITCOIN_SEND]: send } : {}), [BITCOIN_SIGN_PSBT]: signPsbt },
    transactions: { [BITCOIN_FAMILY]: "*" },
  };
}
