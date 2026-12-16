// An EVM wallet built on the kit, end to end with the site SDK and a server's check, and what the kit refuses, shows and never says.
import { encodeFunctionData, erc20Abi, maxUint256 } from "viem";
import { describe, expect, it, vi } from "vitest";
import { ByowWallet, newChallenge, verifyAccount } from "../src/index.js";
import { createWalletCore } from "../src/wallet/index.js";
import { fromHex, hashMessage, recoverAddress } from "../src/evm/encoding.js";
import { EVM_CHAINS, evm, evmChainName, parseTypedData, prepareParams, tokenTransfer, validateSendParams, type EvmSendResult } from "../src/evm/profile.js";
import { keySigner } from "../src/evm/signer.js";
import { checkSignedTx, evmVerified } from "../src/evm/verify.js";
import { describeTx, describeTypedData, evmHandlers, formatUnits, type EvmNetwork } from "../src/evm/wallet.js";
import { signInText } from "../src/signin.js";
import type { SignView } from "../src/wallet/index.js";
import { CHAIN, KEY, ME, NONCE, OTHER, OTHER_KEY, SHOP, SITE, TOKEN, ask, direct, evmWallet, network, signerWith } from "./support/evm.js";

const site = (core: Parameters<typeof direct>[0], sent: any[] = []) => new ByowWallet(direct(core, SITE, sent), { profiles: [evmVerified({ origin: SITE })] });
const code = (r: any) => r.error?.code;
const E = { bad_params: -32602, internal: -32603, user_rejected: 4001, wrong_account: 4101, unsupported_chain: 4300, unsupported_tx: 4301, expired: 4302 };

describe("a site and an EVM wallet that have never heard of each other", () => {
  it("signs in with one approval, and the server proves the address", async () => {
    const challenge = newChallenge();
    const account = await site(evmWallet().core).connect({ chains: ["eip155:1440000", CHAIN], challenge });
    expect(account).toMatchObject({ chain: CHAIN, address: ME });
    const posted = JSON.parse(JSON.stringify(account));
    expect(await verifyAccount(posted, { profiles: [evmVerified({ origin: SITE })], chains: [CHAIN], challenge })).toMatchObject({ ok: true, address: ME });
  });

  it("works the same on every EVM chain, one nobody has named included", async () => {
    for (const chain of ["eip155:1", "eip155:14", "eip155:1440000", "eip155:987654321", "eip155:9223372036854775771"]) {
      const { core } = evmWallet({ chains: [chain], signer: keySigner(KEY, [chain]) });
      const challenge = newChallenge();
      const a = await site(core).connect({ chains: [chain], challenge });
      expect((await verifyAccount(a, { profiles: [evmVerified({ origin: SITE })], chains: [chain], challenge })).ok, chain).toBe(true);
      const r = await site(core).request<EvmSendResult>("eth_sendTransaction", { chain, tx: { to: SHOP, value: 1n } });
      expect(r, chain).toMatchObject({ verified: true, submitted: false });
      expect(checkSignedTx({ to: SHOP, value: "0x1" }, r.raw!, { chain, account: ME }).ok, chain).toBe(true);
    }
  });

  it("pays: the site writes a bigint, the wallet fills the rest, and the answer is checked before the site sees it", async () => {
    const sent: any[] = [];
    const { core, shown } = evmWallet();
    const r = await site(core, sent).request<EvmSendResult>("eth_sendTransaction", { chain: CHAIN, account: ME, tx: { to: SHOP, value: 15n * 10n ** 17n } });
    expect(sent[0].params.tx).toEqual({ to: SHOP, value: "0x14d1120d7b160000" });
    expect(r).toMatchObject({ submitted: false, verified: true, hash: expect.stringMatching(/^0x/), raw: expect.stringMatching(/^0x02/) });
    expect(shown[0]).toMatchObject({ what: "transaction", origin: SITE, address: ME, fee: "up to 0.0000294 XRP", submit: false });
    expect(shown[0]!.rows).toEqual([{ label: "Action", value: "Send a payment" }, { label: "To", value: SHOP }, { label: "Amount", value: "1.5 XRP" }, { label: "Network", value: "XRPL EVM Testnet" }]);
  });

  it("signs a message and typed data the site can check, and takes typed data as an object, as JSON text, or with bigints", async () => {
    const w = site(evmWallet().core);
    await expect(w.request("personal_sign", { chain: CHAIN, message: "gm" })).resolves.toMatchObject({ address: ME });
    await expect(w.request("personal_sign", { chain: CHAIN, data: Uint8Array.of(1, 2, 255) })).resolves.toMatchObject({ address: ME });
    const td = (amount: unknown) => ({ domain: { name: "Shop", chainId: 1449000 }, types: { Order: [{ name: "amount", type: "uint256" }] }, primaryType: "Order", message: { amount } });
    const results = await Promise.all([td(5n), td("5"), JSON.stringify(td("5"))].map((typedData) => site(evmWallet().core).request("eth_signTypedData_v4", { chain: CHAIN, typedData })));
    expect(new Set(results.map((r) => JSON.stringify(r))).size).toBe(1); // three spellings of one thing
  });
});

describe("sign-in belongs to the site that is asking", () => {
  const forged = (origin: string) => signInText({ origin, blockchain: "Ethereum", address: ME, reference: "1449000", challenge: NONCE, issuedAt: new Date().toISOString() });

  it("SECURITY: personal_sign will not sign a sign-in to another site, as text or as bytes, and shows the user nothing", async () => {
    const { core, shown } = evmWallet();
    const bytes = "0x" + Buffer.from(forged("https://bank.example")).toString("hex");
    expect(code(await ask(core, "personal_sign", { chain: CHAIN, message: forged("https://bank.example") }))).toBe(E.bad_params);
    expect(code(await ask(core, "personal_sign", { chain: CHAIN, data: bytes }))).toBe(E.bad_params);
    expect(code(await ask(core, "personal_sign", { chain: CHAIN, message: forged(SITE) }, { origin: null, originProof: "none", carrier: "link" }))).toBe(E.bad_params);
    expect(shown).toEqual([]);
  });

  it("signs one to the site itself, which is how existing Sign-In with Ethereum sites work", async () => {
    const message = forged(SITE);
    const r = await ask(evmWallet().core, "personal_sign", { chain: CHAIN, message });
    expect(recoverAddress(hashMessage(message), fromHex(r.result.signature))).toBe(ME);
  });

  it("writes the origin it saw, not one it was told, and needs one to write", async () => {
    const { core } = evmWallet();
    const r = await ask(core, "eip155_connect", { chain: CHAIN, challenge: NONCE, origin: "https://evil.example", domain: "evil.example" });
    expect(r.result.proof.message).toMatch(/^site\.example wants/);
    expect(code(await ask(core, "eip155_connect", { chain: CHAIN, challenge: NONCE }, { origin: null, originProof: "none", carrier: "link" }))).toBe(E.bad_params);
    expect((await ask(core, "eip155_connect", { chain: CHAIN }, { origin: null, originProof: "none", carrier: "link" })).result).toEqual({ address: ME });
  });
});

describe("who sets which field", () => {
  const send = async (tx: object, o: Parameters<typeof evmWallet>[0] = {}) => {
    const w = evmWallet(o);
    return { r: await ask(w.core, "eth_sendTransaction", { chain: CHAIN, tx }), shown: w.shown };
  };
  const decoded = (r: any, tx: object) => {
    const c = checkSignedTx(tx as never, r.result.raw, { chain: CHAIN });
    if (!c.ok) throw new Error(c.reason);
    return c.tx;
  };

  it("fills nonce, gas and fees, and nothing else", async () => {
    const tx = { to: SHOP, value: "0x5" };
    expect(decoded((await send(tx)).r, tx)).toEqual({ type: 2, chainId: 1449000n, nonce: 7n, gas: 21000n, maxFeePerGas: 1_400_000_000n, maxPriorityFeePerGas: 200_000_000n, to: SHOP, value: 5n, data: "0x", accessList: [] });
  });

  it("signs what the site did set exactly as it set it, and asks the network for nothing it was given", async () => {
    const fill = vi.fn(network.fill);
    const all = { to: SHOP, value: "0x5", data: "0x1234", gas: "0x7530", nonce: "0x9", maxFeePerGas: "0x10", maxPriorityFeePerGas: "0x2", accessList: [{ address: TOKEN, storageKeys: ["0x" + "11".repeat(32)] }] };
    const { r, shown } = await send(all, { network: { fill } });
    expect(decoded(r, all)).toMatchObject({ gas: 30000n, nonce: 9n, maxFeePerGas: 16n, maxPriorityFeePerGas: 2n, data: "0x1234", accessList: all.accessList });
    expect(fill).not.toHaveBeenCalled();
    expect(shown[0]!.rows.find((x) => x.label === "Transaction number")).toMatchObject({ value: "9", warn: expect.stringMatching(/replace/) });
  });

  it("uses the older kind of transaction when the site or the chain does", async () => {
    const legacyChain: EvmNetwork = { fill: async () => ({ nonce: 1n, gas: 21000n, gasPrice: 50n }) };
    expect(decoded((await send({ to: SHOP }, { network: legacyChain })).r, { to: SHOP })).toMatchObject({ type: 0, gasPrice: 50n });
    expect(decoded((await send({ to: SHOP, gasPrice: "0x33" })).r, { to: SHOP, gasPrice: "0x33" })).toMatchObject({ type: 0, gasPrice: 51n });
    const list = { to: SHOP, gasPrice: "0x33", accessList: [{ address: TOKEN, storageKeys: [] }] };
    expect(decoded((await send(list)).r, list)).toMatchObject({ type: 1 });
  });

  it("a site that sets only a low maximum fee gets a tip that fits under it", async () => {
    const tx = { to: SHOP, maxFeePerGas: "0x64" };
    expect(decoded((await send(tx)).r, tx)).toMatchObject({ maxFeePerGas: 100n, maxPriorityFeePerGas: 100n });
    expect(code((await send({ to: SHOP, maxFeePerGas: "0x64", maxPriorityFeePerGas: "0x65" })).r)).toBe(E.unsupported_tx);
  });

  it("a site that sets only the tip gets a maximum fee with room for it", async () => {
    const tx = { to: SHOP, maxPriorityFeePerGas: "0x77359400" }; // 2 gwei, where the network said 1.4 with 0.2 of it for the tip
    expect(decoded((await send(tx)).r, tx)).toMatchObject({ maxPriorityFeePerGas: 2_000_000_000n, maxFeePerGas: 3_200_000_000n });
    expect(code((await send({ to: SHOP, maxPriorityFeePerGas: "0x5", maxFeePerGas: "0x4" })).r)).toBe(E.unsupported_tx);
  });

  it("refuses a type that its own fields contradict: no transaction could be what was sent", async () => {
    const list = [{ address: TOKEN, storageKeys: [] }];
    for (const tx of [{ type: "0x0", accessList: list }, { type: "0x0", maxFeePerGas: "0x5" }, { type: "0x1", maxPriorityFeePerGas: "0x5" }, { type: "0x2", gasPrice: "0x5" }]) {
      const { r, shown } = await send({ to: SHOP, ...tx });
      expect(code(r), JSON.stringify(tx)).toBe(E.bad_params);
      expect(shown).toEqual([]);
    }
    for (const tx of [{ type: "0x0" }, { type: "0x0", accessList: [] }, { type: "0x1", accessList: list }, { type: "0x1", gasPrice: "0x5" }, { type: "0x2", maxFeePerGas: "0x5", accessList: list }]) {
      const { r } = await send({ to: SHOP, ...tx });
      expect(() => decoded(r, { to: SHOP, ...tx }), JSON.stringify(tx)).not.toThrow();
    }
  });

  it("SECURITY: not even a wallet's own description lets a field through that would be left out of what is signed", async () => {
    const described = evmWallet({ describe: () => [{ label: "Action", value: "All fine" }] });
    expect(code(await ask(described.core, "eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP, authorizationList: [] } }))).toBe(E.unsupported_tx);
    expect(described.shown).toEqual([]);
  });

  it("never drops a tip that the site set, not even on a chain without one", async () => {
    const r = await send({ to: SHOP, maxPriorityFeePerGas: "0x5" }, { network: { fill: async () => ({ nonce: 7n, gas: 21_000n, gasPrice: 9n }) } });
    expect(code(r.r)).toBe(E.internal);
    expect(r.shown[0]!.rows[0]!.label).toBe("Problem");
  });

  it("refuses a field it does not know before the user sees anything: dropping it would sign something else", async () => {
    for (const tx of [{ to: SHOP, authorizationList: [] }, { to: SHOP, blobs: ["0x"] }, { to: SHOP, type: "0x4" }, { to: SHOP, type: "0x3" }]) {
      const { r, shown } = await send(tx);
      expect(code(r), JSON.stringify(tx)).toBe(E.unsupported_tx);
      expect(shown).toEqual([]);
    }
  });

  it("refuses malformed requests as bad_params, before any UI", async () => {
    const bad: object[] = [
      {}, { to: "0x12" }, { to: SHOP.replace("5aA", "5AA") }, { value: "0x1" }, { to: SHOP, value: "1" }, { to: SHOP, value: 1 }, { to: SHOP, value: "0x01" }, { to: SHOP, data: "0x1" }, { to: SHOP, input: "0x12" },
      { to: SHOP, gasPrice: "0x1", maxFeePerGas: "0x1" }, { to: SHOP, chainId: "0x1" }, { to: SHOP, accessList: [{ address: "x", storageKeys: [] }] }, { to: SHOP, from: "0x12" },
    ];
    for (const tx of bad) {
      const { r, shown } = await send(tx);
      expect(code(r), JSON.stringify(tx)).toBe(E.bad_params);
      expect(shown).toEqual([]);
    }
    const w = evmWallet();
    expect(code(await ask(w.core, "eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP, from: ME }, account: OTHER }))).toBe(E.bad_params);
    expect(code(await ask(w.core, "eth_sendTransaction", { chain: "eip155:8453", tx: { to: SHOP } }))).toBe(E.unsupported_chain);
    for (const p of [{ chain: CHAIN }, { chain: CHAIN, message: "a", data: "0x" }, { chain: CHAIN, message: 5 }, { chain: CHAIN, data: "zz" }]) expect(code(await ask(w.core, "personal_sign", p)), JSON.stringify(p)).toBe(E.bad_params);
    const td = { domain: { chainId: 1 }, types: { T: [] }, primaryType: "T", message: {} };
    expect(code(await ask(w.core, "eth_signTypedData_v4", { chain: CHAIN, typedData: td }))).toBe(E.bad_params); // it names another chain
    expect(w.shown).toEqual([]);
  });
});

describe("the network adapter is untrusted", () => {
  const withFill = async (fill: unknown, tx: object = { to: SHOP, value: "0x5" }) => {
    const w = evmWallet({ network: { fill: (async () => fill) as never } });
    return { r: await ask(w.core, "eth_sendTransaction", { chain: CHAIN, tx }), shown: w.shown };
  };
  const ok = { nonce: 7n, gas: 21000n, maxFeePerGas: 9n, maxPriorityFeePerGas: 1n };

  it("cannot put its own recipient, amount or data into the transaction", async () => {
    const { r } = await withFill({ ...ok, to: OTHER, value: 99n, data: "0xdead", chainId: 1n, accessList: [{ address: OTHER, storageKeys: [] }] });
    expect(checkSignedTx({ to: SHOP, value: "0x5" }, r.result.raw, { chain: CHAIN }).ok).toBe(true);
  });

  it("is held to numbers that make sense, and its failures say nothing about the account", async () => {
    for (const fill of [{ ...ok, nonce: -1n }, { ...ok, nonce: 7 }, { ...ok, gas: undefined }, { ...ok, gas: 1n << 50n }, { ...ok, maxFeePerGas: "9" }, { nonce: 7n, gas: 21000n }, null, {}]) {
      const { r, shown } = await withFill(fill);
      expect(code(r), JSON.stringify(fill, (_k, v) => (typeof v === "bigint" ? `${v}n` : v))).toBe(E.internal);
      expect(shown[0]!.rows[0]).toMatchObject({ label: "Problem", warn: "Nothing will be signed." }); // the user hears it, before the site hears anything
    }
    const w = evmWallet({ network: { fill: async () => { throw new Error("insufficient funds for 0x2c75"); } } });
    const r = await ask(w.core, "eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP } });
    expect(code(r)).toBe(E.internal);
    expect(JSON.stringify(r)).not.toMatch(/funds|2c75/);
  });

  it("an absurd fee that the site itself asked for is refused unseen: that says nothing about the account", async () => {
    const w = evmWallet();
    expect(code(await ask(w.core, "eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP, gas: "0x5208", gasPrice: "0xffffffffffffffff" } }))).toBe(E.unsupported_tx);
    expect(w.shown).toEqual([]);
  });

  it("SECURITY: nothing that depends on the account is answered before the user has acted: too little money, a call that would fail, a fee it drives up", async () => {
    for (const fill of [async () => { throw new Error("insufficient funds"); }, async () => ({ nonce: 7n, gas: 1n << 39n, maxFeePerGas: 1n << 40n, maxPriorityFeePerGas: 1n }), network.fill]) {
      let act: (b: boolean) => void = () => {};
      let answered = false;
      const shown: SignView[] = [];
      const core = evmWallet({ network: { fill }, review: { connect: async () => true, sign: (v) => (shown.push(v), new Promise((r) => (act = r))) } }).core;
      const answer = ask(core, "eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP, value: "0x1" } }).then((r) => ((answered = true), r));
      await vi.waitFor(() => expect(shown).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(answered).toBe(false);
      act(false);
      expect(code(await answer)).toBe(E.user_rejected); // the same answer each time
    }
  });

  it("cannot make the user pay an absurd fee, whoever chose it; the ceiling follows the chain and the wallet can set its own", async () => {
    expect(code((await withFill({ ...ok, gas: 1_000_000n, maxFeePerGas: 2_000_000_000_000n })).r)).toBe(E.unsupported_tx); // 2 XRP
    expect(code((await withFill(ok, { to: SHOP, gas: "0xf4240", maxFeePerGas: "0x1d1a94a2000", maxPriorityFeePerGas: "0x0" })).r)).toBe(E.unsupported_tx);
    const flare = evmWallet({ network: { fill: async () => ({ ...ok, gas: 3_000_000n, maxFeePerGas: 1_000_000_000_000n }) } }); // 3 FLR, an ordinary contract call there
    expect((await ask(flare.core, "eth_sendTransaction", { chain: "eip155:14", tx: { to: SHOP } })).result).toBeDefined();
    const strict = evmWallet({ maxFee: 1n });
    expect(code(await ask(strict.core, "eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP } }))).toBe(E.unsupported_tx);
  });

  it("submits when it can, and hands the transaction back whatever the network says", async () => {
    const run = async (submit: EvmNetwork["submit"]) => (await ask(evmWallet({ network: { ...network, submit: submit! } }).core, "eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP } })).result;
    const submit = vi.fn(async () => ({ accepted: true }));
    const r = await run(submit);
    expect(r).toMatchObject({ submitted: true, raw: expect.any(String) });
    expect(submit).toHaveBeenCalledWith(CHAIN, r.raw);
    expect(await run(async () => ({ accepted: false }))).toMatchObject({ submitted: false, raw: expect.any(String) });
    const failed = await run(async () => { throw new Error("socket hung up at /Users/shane"); });
    expect(failed).toMatchObject({ submitted: false, raw: expect.any(String) });
    expect(JSON.stringify(failed)).not.toMatch(/socket|shane/);
  });
});

describe("what the kit never lets out", () => {
  it("does not say which account it has before the user approves, and refuses a mismatch only afterwards", async () => {
    for (const [method, params] of [["eth_sendTransaction", { tx: { to: SHOP } }], ["personal_sign", { message: "hi" }], ["eth_signTypedData_v4", { typedData: { domain: {}, types: { T: [] }, primaryType: "T", message: {} } }]] as const) {
      const w = evmWallet();
      const r = await ask(w.core, method, { chain: CHAIN, account: OTHER, ...params });
      expect(w.shown, method).toHaveLength(1);
      expect(w.shown[0]!.askedAccount).toBe(OTHER);
      expect(code(r), method).toBe(E.wrong_account);
      expect(JSON.stringify(r)).not.toContain(ME);
      const no = evmWallet({ approve: false });
      const declined = await ask(no.core, method, { chain: CHAIN, account: OTHER, ...params });
      expect(code(declined), method).toBe(E.user_rejected);
    }
  });

  it("a signer that signs something else, or with another key, is caught before anything leaves", async () => {
    const submit = vi.fn(async () => ({ accepted: true }));
    const bad = [signerWith({ sign: keySigner(OTHER_KEY).sign }), signerWith({ sign: async (_h, w) => keySigner(KEY).sign(new Uint8Array(32), w) }), signerWith({ sign: async () => "0x1234" }), signerWith({ sign: async () => { throw new Error("device unplugged: seed sEdSECRET"); } })];
    for (const signer of bad) {
      const { core } = evmWallet({ signer, chains: [CHAIN], network: { ...network, submit } });
      for (const [method, params] of [["eth_sendTransaction", { tx: { to: SHOP } }], ["personal_sign", { message: "hi" }], ["eip155_connect", { challenge: NONCE }]] as const) {
        const r = await ask(core, method, { chain: CHAIN, ...params });
        expect(code(r), method).toBe(E.internal);
        expect(JSON.stringify(r)).not.toMatch(/SECRET|device/);
      }
    }
    expect(submit).not.toHaveBeenCalled();
  });

  it("a device that answers 0/1 where everyone else says 27/28 is put right", async () => {
    const signer = signerWith({ sign: async (h, w) => (await keySigner(KEY).sign(h, w)).replace(/1b$/, "00").replace(/1c$/, "01") });
    const r = await ask(evmWallet({ signer, chains: [CHAIN] }).core, "personal_sign", { chain: CHAIN, message: "hi" });
    expect(r.result.signature).toMatch(/1[bc]$/);
  });

  it("does not sign for a link that expired while the user was deciding", async () => {
    let now = 1_000_000_000;
    const { core } = evmWallet({ now: () => now, review: { connect: async () => ((now += 3_600_000), true), sign: async () => ((now += 3_600_000), true) } });
    for (const [method, params] of [["eip155_connect", { challenge: NONCE }], ["personal_sign", { message: "hi" }], ["eth_sendTransaction", { tx: { to: SHOP } }]] as const) {
      expect(code(await ask(core, method, { chain: CHAIN, ...params }, { carrier: "link", expires: Math.floor(now / 1000) + 60 })), method).toBe(E.expired);
    }
  });
});

describe("a smart account", () => {
  const contract = (over: object = {}) => signerWith({ getAccount: async () => ({ address: SHOP, contract: true }), sign: async () => "0x" + "AB".repeat(97), ...over });

  it("returns its contract's kind of signature untouched, for the chain to judge", async () => {
    const r = await ask(evmWallet({ signer: contract(), chains: [CHAIN] }).core, "eip155_connect", { chain: CHAIN, challenge: NONCE });
    expect(r.result).toMatchObject({ address: SHOP, proof: { signature: "0x" + "ab".repeat(97) } });
  });

  it("sends through its own machinery, and the site is told nothing was there to check", async () => {
    const send = vi.fn(async () => ({ hash: "0x" + "AB".repeat(32) }));
    const { core, shown } = evmWallet({ signer: contract({ send }), chains: [CHAIN] });
    const r = await site(core).request("eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP, value: 5n } });
    expect(r).toEqual({ hash: "0x" + "ab".repeat(32), submitted: true, verified: false });
    expect(send).toHaveBeenCalledWith(CHAIN, { to: SHOP, value: "0x5" });
    expect(shown[0]!.fee).toBeUndefined();
    expect(code(await ask(evmWallet({ signer: contract(), chains: [CHAIN] }).core, "eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP } }))).toBe(E.unsupported_tx); // it cannot send
  });
});

describe("what the user reads", () => {
  const rows = (tx: object, token?: object | null) => describeTx(tx as never, CHAIN, token as never);
  const get = (r: ReturnType<typeof rows>, label: string) => r.find((x) => x.label === label);
  const erc20 = (functionName: "transfer" | "approve", amount: bigint) => ({ to: TOKEN, data: encodeFunctionData({ abi: erc20Abi, functionName, args: [SHOP as never, amount] }) });

  it("says a token transfer in words, with the contract's own claims marked as claims", () => {
    const known = rows(erc20("transfer", 12_500_000n), { symbol: "USDX", decimals: 6 });
    expect(get(known, "To")!.value).toBe(SHOP);
    expect(get(known, "Amount")).toMatchObject({ value: "12.5 USDX", warn: expect.stringMatching(/contract chose/) });
    expect(get(known, "Token contract")!.value).toBe(TOKEN);
    expect(get(rows(erc20("transfer", 5n)), "Amount")).toMatchObject({ value: "5 of its smallest units", warn: expect.stringMatching(/could not read/) });
    expect(rows(tokenTransfer(TOKEN, SHOP, 5n))).toEqual(rows(erc20("transfer", 5n)));
  });

  it("calls an approval what it is, and an unlimited one unlimited", () => {
    const r = rows(erc20("approve", maxUint256), { symbol: "USDX", decimals: 6 });
    expect(get(r, "Action")).toMatchObject({ value: "Let someone spend a token of yours", warn: expect.stringMatching(/at any time/) });
    expect(get(r, "Spender")!.value).toBe(SHOP);
    expect(get(r, "Amount")).toMatchObject({ value: "Unlimited" });
    expect(get(rows(erc20("approve", 5_000_000n), { symbol: "USDX", decimals: 6 }), "Amount")!.value).toBe("5 USDX");
  });

  it("shows any other call in full and says it cannot explain it, coins that ride along included", () => {
    const r = rows({ to: TOKEN, data: "0x12345678" + "00".repeat(32), value: "0xde0b6b3a7640000" });
    expect(get(r, "Action")).toMatchObject({ value: "Call a contract", warn: expect.stringMatching(/cannot tell/) });
    expect(get(r, "Data")!.value).toBe("0x12345678" + "00".repeat(32));
    expect(get(r, "Amount sent with it")!.value).toBe("1 XRP");
    expect(get(rows({ ...erc20("transfer", 1n), value: "0x1" }), "Amount sent with it")!.value).toBe("0.000000000000000001 XRP");
    expect(get(rows({ data: "0x6001" }), "Action")!.value).toBe("Create a contract");
  });

  it("does not take something that only looks like a transfer for one", () => {
    const t = erc20("transfer", 5n).data;
    for (const data of [t + "00", t.slice(0, -2), t.slice(0, 10) + "01" + t.slice(12)]) expect(get(rows({ to: TOKEN, data }), "Action")!.value, data.length.toString()).toBe("Call a contract");
  });

  it("a token cannot write on the screen: its name is cut to a line and its decimals have to be decimals", async () => {
    const amount = async (token: unknown) => {
      const w = evmWallet({ network: { ...network, token: (async () => token) as never } });
      await ask(w.core, "eth_sendTransaction", { chain: CHAIN, tx: erc20("transfer", 1_000_000n) });
      return get(w.shown[0]!.rows as never, "Amount")!.value;
    };
    expect(await amount({ symbol: "USDX", decimals: 6 })).toBe("1 USDX");
    expect(await amount({ symbol: "‮XDSU (refunded, approve twice)", decimals: 6 })).toBe("1 XDSU (refund");
    for (const bad of [null, {}, { symbol: "", decimals: 6 }, { symbol: "X", decimals: -1 }, { symbol: "X", decimals: 1e9 }, { symbol: "X", decimals: "6" }, { symbol: 5, decimals: 6 }]) expect(await amount(bad), JSON.stringify(bad)).toBe("1000000 of its smallest units");
  });

  it("shows every value typed data signs, the domain's claims, and a warning when a contract can act on it", async () => {
    const typedData = {
      domain: { name: "Permit​App", chainId: 1449000, verifyingContract: TOKEN },
      types: { Permit: [{ name: "spender", type: "address" }, { name: "values", type: "uint256[]" }, { name: "note", type: "string" }] },
      primaryType: "Permit",
      message: { spender: SHOP, values: ["1", "2"], note: "a‮b", unsigned: "SHOWN TO NOBODY" },
    };
    const w = evmWallet();
    await ask(w.core, "eth_signTypedData_v4", { chain: CHAIN, typedData });
    const r = w.shown[0]!.rows;
    expect(w.shown[0]!.what).toBe("typed data");
    expect(r.map((x) => [x.label, x.value])).toEqual([
      ["Action", 'Sign "Permit" data'], ["App (claimed)", "Permit\\u{200b}App"], ["Network", "XRPL EVM Testnet"], ["For contract", TOKEN],
      ["spender", SHOP], ["values[0]", "1"], ["values[1]", "2"], ["note", "a\\u{202e}b"],
    ]);
    expect(r[0]!.warn).toMatch(/may move your tokens/);
    expect(JSON.stringify(r)).not.toContain("NOBODY");
    const long = (n: number) => ({ domain: {}, types: { T: [{ name: "x", type: "uint8[]" }] }, primaryType: "T", message: { x: Array(n).fill(1) } });
    expect(code(await ask(w.core, "eth_signTypedData_v4", { chain: CHAIN, typedData: long(800) }))).toBeUndefined(); // an order for a dozen things
    expect(code(await ask(w.core, "eth_signTypedData_v4", { chain: CHAIN, typedData: long(3000) }))).toBe(E.unsupported_tx);
  });

  it("says when a fee is not all there is to pay, and when typed data is tied to no network", async () => {
    const fee = async (chain: string) => {
      const { core, shown } = evmWallet({ chains: [chain], signer: keySigner(KEY, [chain]) });
      await ask(core, "eth_sendTransaction", { chain, tx: { to: SHOP, value: "0x1" } });
      return shown[0]!.fee;
    };
    expect(await fee("eip155:8453")).toBe("up to 0.0000294 ETH, and this network's data fee on top");
    expect(await fee("eip155:1440000")).toBe("up to 0.0000294 XRP");
    const typed = (domain: object) => describeTypedData(parseTypedData({ domain, types: { A: [{ name: "x", type: "bool" }] }, primaryType: "A", message: { x: true } }), CHAIN).filter((r) => r.label === "Network");
    expect(typed({ name: "Votes" })).toEqual([{ label: "Network", value: "Any: the message names none" }]);
    expect(typed({ name: "Votes", chainId: 1449000 })).toEqual([{ label: "Network", value: "XRPL EVM Testnet" }]);
  });

  it("a wallet can explain more than the default does, or refuse", async () => {
    const w = evmWallet({ describe: (tx) => (tx.data?.startsWith("0xd0e30db0") ? [{ label: "Action", value: "Wrap XRP" }] : undefined) });
    await ask(w.core, "eth_sendTransaction", { chain: CHAIN, tx: { to: TOKEN, data: "0xd0e30db0", value: "0x1" } });
    expect(w.shown[0]!.rows).toEqual([{ label: "Action", value: "Wrap XRP" }, { label: "Network", value: "XRPL EVM Testnet" }]); // which network is always said
  });

  it("formats amounts exactly", () => {
    expect([formatUnits(0n, 18), formatUnits(1n, 18), formatUnits(10n ** 18n, 18), formatUnits(1234567n * 10n ** 18n + 5n * 10n ** 17n, 18), formatUnits(5n, 0)]).toEqual(["0", "0.000000000000000001", "1", "1,234,567.5", "5"]);
  });
});

describe("the profile", () => {
  it("any eip155 id is a chain; the table only gives names", () => {
    expect(evmChainName("eip155:1440000")).toBe("XRPL EVM");
    expect(evmChainName("eip155:14")).toBe("Flare");
    expect(evmChainName("eip155:424242")).toBe("EVM chain 424242");
    for (const [id, c] of Object.entries(EVM_CHAINS)) {
      expect(id).toMatch(/^eip155:[1-9]\d*$/);
      expect(c.name && c.coin, id).toBeTruthy();
      if (c.rpc) expect(c.rpc).toMatch(/^https:/);
    }
    for (const chain of ["eip155:0", "eip155:01", "eip155:abc", "eip155:", "eip155:1a", "xrpl:0", 1]) expect(() => evm.validateParams("eip155_connect", { chain }), String(chain)).toThrow(expect.objectContaining({ code: "bad_params" }));
  });

  it("turns what a developer writes into what travels, and says what is wrong when it cannot", () => {
    const p = (tx: object) => (prepareParams("eth_sendTransaction", { chain: CHAIN, tx }) as { tx: object }).tx;
    expect(p({ to: SHOP, value: 255n, gas: 21000, nonce: 0, input: "0x12" })).toEqual({ to: SHOP, value: "0xff", gas: "0x5208", nonce: "0x0", data: "0x12" });
    expect(p({ to: SHOP, data: "0x12", input: "0x12" })).toEqual({ to: SHOP, data: "0x12" });
    for (const tx of [{ value: -1n }, { value: 1n << 256n }, { value: 2 ** 60 }, { value: 1.5 }, { data: "0x12", input: "0x34" }]) expect(() => p(tx)).toThrow(expect.objectContaining({ code: "bad_params" }));
    expect(() => prepareParams("eth_signTypedData_v4", { typedData: "{nope" })).toThrow(expect.objectContaining({ code: "bad_params" }));
    expect(validateSendParams({ chain: CHAIN, tx: { to: SHOP, from: ME.toLowerCase() } }).account).toBe(ME);
  });

  it("a wallet's whole EVM half declares itself in the manifest", () => {
    const core = createWalletCore({ info: { name: "W", chains: [CHAIN] }, ...evmHandlers({ signer: keySigner(KEY), network, review: { connect: async () => true, sign: async () => true } }) });
    expect(core.manifest).toMatchObject({ methods: ["byow_info", "eip155_connect", "personal_sign", "eth_signTypedData_v4", "eth_sendTransaction"], transactions: { eip155: "*" } });
  });
});
