// "Existing EVM libraries just work" is a claim about other people's code, so it is tested with other people's code: viem, ethers
// and wagmi drive a BYOW wallet through the EIP-1193 provider. Then the other way round: wallets that announce themselves the
// EIP-6963 way, used through BYOW.
import * as wagmi from "@wagmi/core";
import { createConfig, injected } from "@wagmi/core";
import { BrowserProvider, TypedDataEncoder, verifyMessage as ethersVerify } from "ethers";
import { UserRejectedRequestError, createPublicClient, createWalletClient, custom, defineChain, parseEther, recoverTypedDataAddress, verifyMessage } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage, generateSiweNonce } from "viem/siwe";
import { describe, expect, it, vi } from "vitest";
import { ByowError, ByowWallet, newChallenge, verifyAccount, type AnnouncedWallet } from "../src/index.js";
import { decodeTx, fromHex } from "../src/evm/encoding.js";
import { discoverInjectedWallets, injectedCarrier } from "../src/evm/injected.js";
import { eip1193Provider } from "../src/evm/provider.js";
import { keySigner } from "../src/evm/signer.js";
import { evmVerified } from "../src/evm/verify.js";
import { xrpl } from "../src/xrpl/profile.js";
import { CHAIN, KEY, ME, OTHER, SHOP, SITE, chainOf, direct, evmWallet, network } from "./support/evm.js";

const testnet = defineChain({ id: 1449000, name: "XRPL EVM Testnet", nativeCurrency: { name: "XRP", symbol: "XRP", decimals: 18 }, rpcUrls: { default: { http: ["http://unused.invalid"] } } });
const typedData = { domain: { name: "Shop", chainId: 1449000 }, types: { Order: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }] }, primaryType: "Order", message: { to: SHOP, amount: 5n } } as const;

/** A chain that mines whatever it is sent at once. */
function node() {
  const mined = new Map<string, any>();
  const rpc = chainOf(CHAIN, {
    eth_blockNumber: "0x64",
    eth_estimateGas: "0x5208",
    eth_gasPrice: "0x9",
    eth_getBalance: "0xde0b6b3a7640000",
    eth_sendRawTransaction: ([raw]: [string]) => {
      const { tx, from, hash } = decodeTx(fromHex(raw));
      mined.set(hash, { hash, from, to: tx.to, value: "0x" + tx.value.toString(16), input: tx.data, nonce: "0x" + tx.nonce.toString(16), gas: "0x5208", gasPrice: "0x9", maxFeePerGas: "0x9", maxPriorityFeePerGas: "0x1", type: "0x2", chainId: "0x161c28", blockNumber: "0x64", blockHash: "0x" + "11".repeat(32), transactionIndex: "0x0", r: "0x" + "22".repeat(32), s: "0x" + "33".repeat(32), v: "0x0", yParity: "0x0", accessList: [] });
      return hash;
    },
    eth_getTransactionByHash: ([hash]: [string]) => mined.get(hash) ?? null,
  });
  return { rpc, mined };
}

function setup(o: Parameters<typeof evmWallet>[0] = {}) {
  const { rpc, mined } = node();
  const w = evmWallet(o);
  const sent: any[] = [];
  const wallet = new ByowWallet(direct(w.core, SITE, sent), { profiles: [evmVerified({ origin: SITE })] });
  return { provider: eip1193Provider(wallet, { chains: { [CHAIN]: rpc, "eip155:14": chainOf("eip155:14", { eth_blockNumber: "0x1" }) } }), rpc, mined, sent, shown: w.shown };
}

describe("viem", () => {
  it("connects, signs, signs typed data and sends, through a wallet it has never heard of", async () => {
    const { provider, rpc, mined, shown } = setup();
    const client = createWalletClient({ chain: testnet, transport: custom(provider) });
    const [account] = await client.requestAddresses();
    expect(account).toBe(ME);
    expect(await client.getAddresses()).toEqual([ME]);
    expect(await client.getChainId()).toBe(1449000);

    const signature = await client.signMessage({ account: account!, message: "gm 😀" });
    expect(await verifyMessage({ address: ME as never, message: "gm 😀", signature })).toBe(true);
    expect(shown.at(-1)!.rows).toEqual([{ label: "Message", value: "gm 😀" }]); // the user read words, not hex

    const sig = await client.signTypedData({ account: account!, ...typedData });
    expect(await recoverTypedDataAddress({ ...typedData, signature: sig })).toBe(ME);

    const hash = await client.sendTransaction({ account: account!, to: SHOP as never, value: parseEther("1.5") });
    expect(mined.get(hash)).toMatchObject({ from: ME, to: SHOP, value: "0x14d1120d7b160000" });
    expect(rpc.calls.filter((c) => c.method === "eth_sendRawTransaction")).toHaveLength(1); // this wallet cannot submit, so the adapter did
    expect(await createPublicClient({ chain: testnet, transport: custom(provider) }).getBalance({ address: ME as never })).toBe(10n ** 18n); // reads go to the chain
  });

  it("sees a person's no as a rejection, and nothing else as one", async () => {
    const no = createWalletClient({ chain: testnet, transport: custom(setup({ approve: false }).provider) });
    await expect(no.requestAddresses()).rejects.toThrow(UserRejectedRequestError);
    for (const code of ["popup_blocked", "timeout", "busy", "internal", "invalid_response"] as const) {
      const wallet = new ByowWallet({ kind: "window", call: async () => Promise.reject(new ByowError(code, "what happened")) }, { profiles: [evmVerified({ origin: SITE })] });
      const client = createWalletClient({ chain: testnet, transport: custom(eip1193Provider(wallet, { chains: { [CHAIN]: "http://unused.invalid" } }), { retryCount: 0 }) });
      const e = await client.requestAddresses().then(() => null, (x: unknown) => x as Error);
      expect(e, code).toBeInstanceOf(Error);
      expect(e, code).not.toBeInstanceOf(UserRejectedRequestError);
    }
  });

  it("switches between the app's chains, and only those", async () => {
    const { provider, sent } = setup();
    const client = createWalletClient({ chain: testnet, transport: custom(provider) });
    const events: unknown[] = [];
    provider.on("chainChanged", (id) => events.push(id));
    await client.switchChain({ id: 14 });
    expect(await client.getChainId()).toBe(14);
    await client.switchChain({ id: 14 });
    expect(events).toEqual(["0xe"]);
    await client.requestAddresses();
    expect(sent.at(-1)).toMatchObject({ params: { chain: "eip155:14" } }); // the wallet is told the chain in every request
    await expect(client.switchChain({ id: 8453 })).rejects.toThrow();
    await expect(provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x2105" }] })).rejects.toMatchObject({ code: 4902 });
  });

  it("an existing Sign-In with Ethereum page works unchanged, and one for another domain is refused by the wallet", async () => {
    const { provider } = setup();
    const client = createWalletClient({ chain: testnet, transport: custom(provider) });
    const [account] = await client.requestAddresses();
    const siwe = (domain: string) => createSiweMessage({ address: account!, chainId: 1449000, domain, nonce: generateSiweNonce(), uri: `https://${domain}/login`, version: "1", statement: "I accept the terms of service." });
    const message = siwe("site.example");
    expect(await verifyMessage({ address: ME as never, message, signature: await client.signMessage({ account: account!, message }) })).toBe(true);
    await expect(client.signMessage({ account: account!, message: siwe("bank.example") })).rejects.toThrow();
  });
});

describe("what real apps send, and what real wallets do (a compatibility check, December 2026)", () => {
  it("an error from the chain reaches a viem app as it was, and not as a method it never called", async () => {
    const rpc = chainOf(CHAIN, { eth_sendRawTransaction: () => Promise.reject(Object.assign(new Error("insufficient funds"), { code: -32000 })), eth_getTransactionByHash: null });
    const provider = eip1193Provider(new ByowWallet(direct(evmWallet().core), { profiles: [evmVerified({ origin: SITE })] }), { chains: { [CHAIN]: rpc } });
    const client = createWalletClient({ chain: testnet, transport: custom(provider) });
    const [account] = await client.requestAddresses();
    // On this code viem tries wallet_sendTransaction, and goes back to the first error only when told that there is no such method.
    await expect(client.sendTransaction({ account: account!, to: SHOP as never, value: 1n })).rejects.toThrow(/insufficient funds/);
  });

  it("takes a transaction with gasLimit, and numbers with zeros in front", async () => {
    const { provider, sent } = setup();
    await provider.request({ method: "eth_requestAccounts" });
    await provider.request({ method: "eth_sendTransaction", params: [{ from: ME, to: SHOP, gasLimit: "0x05208", value: "0x00", nonce: 7 }] });
    expect(sent.at(-1).params.tx).toEqual({ from: ME, to: SHOP, gas: "0x5208", value: "0x0", nonce: "0x7" });
  });

  it("connects on whichever of the app's chains the wallet has, and does not switch to one that it has not", async () => {
    const flareOnly = evmWallet({ chains: ["eip155:14"], signer: keySigner(KEY, ["eip155:14"]) });
    const provider = eip1193Provider(new ByowWallet(direct(flareOnly.core), { profiles: [evmVerified({ origin: SITE })] }), { chains: { [CHAIN]: chainOf(CHAIN), "eip155:14": chainOf("eip155:14") } });
    const seen: unknown[] = [];
    provider.on("chainChanged", (id) => seen.push(id));
    expect(await provider.request({ method: "eth_chainId" })).toBe("0x161c28");
    expect(await provider.request({ method: "eth_requestAccounts" })).toEqual([ME]);
    expect([await provider.request({ method: "eth_chainId" }), seen]).toEqual(["0xe", ["0xe"]]);
    await expect(provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x161c28" }] })).rejects.toMatchObject({ code: 4901 });
    expect(await provider.request({ method: "eth_chainId" })).toBe("0xe");
    // With nobody connected, or a wallet that was never asked, there is nothing to hold it to.
    await provider.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] });
    await expect(provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x161c28" }] })).resolves.toBeNull();
  });

  /** An extension that does what it is told, with whatever is put in `over`. */
  const extension = (over: Record<string, (params: any[]) => unknown>, start = 1) => {
    let chain = start;
    const calls: string[] = [];
    const base: Record<string, (params: any[]) => unknown> = {
      eth_chainId: () => "0x" + chain.toString(16),
      eth_requestAccounts: () => [ME.toLowerCase()],
      wallet_switchEthereumChain: ([{ chainId }]) => ((chain = Number(chainId)), null),
      eth_signTypedData_v4: ([, text]) => privateKeyToAccount(KEY as never).signTypedData(JSON.parse(text)),
    };
    return { calls, move: (id: number) => (chain = id), provider: { request: async ({ method, params }: { method: string; params?: any }) => (calls.push(method), (over[method] ?? base[method] ?? (() => { throw Object.assign(new Error("no"), { code: 4200 }); }))(params ?? [])) } };
  };
  const through = (provider: any) => new ByowWallet(injectedCarrier(provider, "X", { origin: () => SITE }), { profiles: [evmVerified({ origin: SITE })] });

  it("spells out the domain's type for an extension: some take a missing one for an empty one", async () => {
    let got: any;
    const e = extension({ eth_signTypedData_v4: ([, text]) => ((got = JSON.parse(text)), privateKeyToAccount(KEY as never).signTypedData(got)) }, 1449000);
    await expect(through(e.provider).request("eth_signTypedData_v4", { chain: CHAIN, typedData })).resolves.toMatchObject({ address: ME });
    expect(got.types.EIP712Domain).toEqual([{ name: "name", type: "string" }, { name: "chainId", type: "uint256" }]);
  });

  it("gives an extension a moment to have switched, and reads the code that others wrap", async () => {
    const slow = extension({ wallet_switchEthereumChain: ([{ chainId }]) => (setTimeout(() => slow.move(Number(chainId)), 120), null) });
    await expect(through(slow.provider).request("eth_signTypedData_v4", { chain: CHAIN, typedData })).resolves.toMatchObject({ address: ME });
    const wrapped = (code: number) => () => { throw Object.assign(new Error("Internal JSON-RPC error."), { code: -32603, data: { originalError: { code } } }); };
    const no = extension({ wallet_switchEthereumChain: wrapped(4001) });
    await expect(through(no.provider).request("eth_signTypedData_v4", { chain: CHAIN, typedData })).rejects.toMatchObject({ code: "user_rejected" });
    expect(no.calls).not.toContain("wallet_addEthereumChain"); // a person who has said no is not asked another way
    let known = false;
    const unknown = extension({ wallet_addEthereumChain: () => ((known = true), unknown.move(1449000), null), wallet_switchEthereumChain: () => (known ? null : wrapped(4902)()) });
    await expect(through(unknown.provider).request("eth_signTypedData_v4", { chain: CHAIN, typedData })).resolves.toMatchObject({ address: ME });
  });
});

describe("wagmi", () => {
  it("takes the provider as a connector: connects, signs, sends, switches chain and disconnects", async () => {
    vi.stubGlobal("window", new EventTarget()); // it looks for a provider only where there is one
    const { provider, mined, sent } = setup();
    const flare = defineChain({ id: 14, name: "Flare", nativeCurrency: { name: "FLR", symbol: "FLR", decimals: 18 }, rpcUrls: { default: { http: ["http://unused.invalid"] } } });
    const config = createConfig({
      chains: [testnet, flare],
      multiInjectedProviderDiscovery: false,
      storage: null,
      transports: { [testnet.id]: custom(provider), [flare.id]: custom(provider) },
      connectors: [injected({ target: { id: "byow", name: "Any wallet", provider: () => provider as never } })],
    });
    const { accounts, chainId } = await wagmi.connect(config, { connector: config.connectors[0]! });
    expect([accounts, chainId]).toEqual([[ME], 1449000]);
    expect(await verifyMessage({ address: ME as never, message: "gm", signature: await wagmi.signMessage(config, { message: "gm" }) })).toBe(true);
    const hash = await wagmi.sendTransaction(config, { to: SHOP as never, value: 7n });
    expect(mined.get(hash)).toMatchObject({ from: ME, to: SHOP, value: "0x7" });
    await wagmi.switchChain(config, { chainId: 14 });
    await wagmi.signMessage(config, { message: "on Flare" });
    expect(sent.at(-1)).toMatchObject({ params: { chain: "eip155:14" } });
    await wagmi.disconnect(config);
    expect(config.state.status).toBe("disconnected");
    vi.unstubAllGlobals();
  });
});

describe("ethers", () => {
  it("connects, signs, signs typed data, sends and waits, through a wallet it has never heard of", async () => {
    const { provider, mined } = setup();
    const ethers = new BrowserProvider(provider);
    const signer = await ethers.getSigner();
    expect(signer.address).toBe(ME);
    expect(ethersVerify("gm 😀", await signer.signMessage("gm 😀"))).toBe(ME);
    const raw = Uint8Array.of(0, 255, 1);
    expect(ethersVerify(raw, await signer.signMessage(raw))).toBe(ME);
    const types = { Order: [...typedData.types.Order] };
    const sig = await signer.signTypedData(typedData.domain, types, typedData.message);
    expect(sig).toMatch(/^0x[0-9a-f]{130}$/);
    expect(TypedDataEncoder.hash(typedData.domain, types, typedData.message)).toBeDefined();
    const tx = await signer.sendTransaction({ to: SHOP, value: 5n, data: "0x1234" });
    expect(mined.get(tx.hash)).toMatchObject({ from: ME, to: SHOP, value: "0x5", input: "0x1234" });
    ethers.destroy();
  });
});

describe("eip1193Provider", () => {
  it("opens the wallet before anything asynchronous happens: the popup has to be inside the click", () => {
    const call = vi.fn(() => new Promise<never>(() => {}));
    const wallet = new ByowWallet({ kind: "window", call }, { profiles: [evmVerified({ origin: SITE })] });
    const p = eip1193Provider(wallet, { chains: { [CHAIN]: "http://unused.invalid" }, account: ME });
    void p.request({ method: "personal_sign", params: ["0x6869", ME] });
    expect(call).toHaveBeenCalledTimes(1);
    void p.request({ method: "eth_sendTransaction", params: [{ from: ME, to: SHOP }] });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("asks the user once: a connected or remembered account is answered from memory, and forgotten when revoked", async () => {
    const { provider, sent } = setup();
    const seen: unknown[] = [];
    provider.on("accountsChanged", (a) => seen.push(a)).on("connect", (c) => seen.push(c));
    expect(await provider.request({ method: "eth_accounts" })).toEqual([]);
    await provider.request({ method: "eth_requestAccounts" });
    await provider.request({ method: "eth_requestAccounts" });
    expect(sent).toHaveLength(1);
    await provider.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] });
    expect(await provider.request({ method: "eth_accounts" })).toEqual([]);
    expect(seen).toEqual([{ chainId: "0x161c28" }, [ME], []]);
    const wallet = new ByowWallet(direct(evmWallet().core), { profiles: [evmVerified({ origin: SITE })] });
    expect(await eip1193Provider(wallet, { chains: { [CHAIN]: "http://unused.invalid" }, account: ME.toLowerCase() }).request({ method: "eth_accounts" })).toEqual([ME]);
  });

  it("never passes a signing or wallet method on to a node, and signs for nobody but the connected account", async () => {
    const { provider, rpc } = setup();
    await expect(provider.request({ method: "personal_sign", params: ["0x6869", ME] })).rejects.toMatchObject({ code: 4100 });
    await provider.request({ method: "eth_requestAccounts" });
    for (const method of ["eth_sign", "eth_signTransaction", "eth_signTypedData", "eth_signTypedData_v3", "wallet_sendCalls", "wallet_getCapabilities", "personal_unlockAccount"]) {
      await expect(provider.request({ method, params: [] }), method).rejects.toMatchObject({ code: -32601 });
    }
    await expect(provider.request({ method: "eth_sendTransaction", params: [{ from: OTHER, to: SHOP }] })).rejects.toMatchObject({ code: 4100 });
    expect(rpc.calls.map((c) => c.method)).toEqual([]);
  });

  it("takes personal_sign's two arguments in either order, as wallets always have", async () => {
    const { provider } = setup();
    await provider.request({ method: "eth_requestAccounts" });
    const [a, b] = [await provider.request({ method: "personal_sign", params: ["0x6869", ME] }), await provider.request({ method: "personal_sign", params: [ME, "0x6869"] })];
    expect(a).toBe(b);
  });

  it("does not submit what the wallet submitted, and reports a node's refusal with the node's code", async () => {
    const done = setup({ network: { ...network, submit: async () => ({ accepted: true }) } });
    await done.provider.request({ method: "eth_requestAccounts" });
    await done.provider.request({ method: "eth_sendTransaction", params: [{ from: ME, to: SHOP }] });
    expect(done.rpc.calls.map((c) => c.method)).not.toContain("eth_sendRawTransaction");
    const refusing = (message: string, has: object | null) => {
      const rpc = chainOf(CHAIN, { eth_sendRawTransaction: () => Promise.reject(Object.assign(new Error(message), { code: -32000 })), eth_getTransactionByHash: has });
      return eip1193Provider(new ByowWallet(direct(evmWallet().core), { profiles: [evmVerified({ origin: SITE })] }), { chains: { [CHAIN]: rpc }, account: ME }).request({ method: "eth_sendTransaction", params: [{ from: ME, to: SHOP }] });
    };
    await expect(refusing("insufficient funds", null)).rejects.toMatchObject({ code: -32000, message: "insufficient funds" });
    // "I have that one already" is an error in every node's own words, and not a failure.
    for (const words of ["already known", "failed to broadcast transaction: : tx already in mempool"]) await expect(refusing(words, { hash: "0x" })).resolves.toMatch(/^0x[0-9a-f]{64}$/);
  });
});

// ---------------------------------------------------------------------------------------------

const account = privateKeyToAccount(KEY);
const failure = (code: number, message = "secret internal detail") => Object.assign(new Error(message), { code });

/** An extension as it is today: one current chain, EIP-1193, announced with EIP-6963. */
function extension(o: { chainId?: string; knows?: string[]; overrides?: Record<string, (p: any[]) => unknown> } = {}) {
  let chainId = o.chainId ?? "0x1";
  const knows = new Set(o.knows ?? ["0x1", "0x161c28"]);
  const calls: string[] = [];
  const methods: Record<string, (p: any[]) => unknown> = {
    eth_chainId: () => chainId,
    eth_requestAccounts: () => [account.address.toLowerCase(), OTHER.toLowerCase()],
    wallet_switchEthereumChain: ([{ chainId: id }]) => {
      if (!knows.has(id)) throw failure(4902);
      chainId = id;
      return null;
    },
    wallet_addEthereumChain: ([c]) => (knows.add(c.chainId), (added = c), null),
    personal_sign: ([data]) => account.signMessage({ message: { raw: data } }),
    eth_signTypedData_v4: ([, json]) => account.signTypedData(JSON.parse(json)),
    eth_sendTransaction: () => "0x" + "AB".repeat(32),
    ...o.overrides,
  };
  let added: any = null;
  const provider = {
    request: async ({ method, params = [] }: { method: string; params?: any }) => {
      calls.push(method);
      if (!methods[method]) throw failure(4200);
      return methods[method]!(params);
    },
  };
  return { provider, calls, added: () => added, chainId: () => chainId };
}

function announce(target: EventTarget, provider: unknown, info: object = {}) {
  const detail = Object.freeze({ info: { uuid: "350670db-19fa-4704-a166-e52e178b59d2", name: "Example Extension", icon: "data:image/png;base64,iVBORw0KGgo=", rdns: "com.example.wallet", ...info }, provider });
  const send = () => void target.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
  target.addEventListener("eip6963:requestProvider", send);
  send();
}
const through = (provider: any, profiles = [evmVerified({ origin: SITE })]) => new ByowWallet(injectedCarrier(provider, "Example", { origin: () => SITE }), { profiles });

describe("the EVM extensions people already have", () => {
  it("are found the EIP-6963 way, once each, whoever came first, and junk is ignored", () => {
    const target = new EventTarget();
    announce(target, extension().provider);
    const found: AnnouncedWallet[] = [];
    const stop = discoverInjectedWallets((w) => found.push(w), { target });
    announce(target, extension().provider, { uuid: "another-wallet-uuid", name: "Second‮", icon: "data:image/svg+xml;base64,PHN2Zz4=" });
    for (const detail of [null, {}, { info: {} }, { info: { uuid: "x".repeat(20), name: "No provider" } }, { info: { uuid: 5, name: "x" }, provider: { request() {} } }, { info: { uuid: "x".repeat(20), name: "ㅤ" }, provider: { request() {} } }]) target.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
    target.dispatchEvent(new Event("eip6963:requestProvider"));
    expect(found.map((w) => [w.name, w.icon !== undefined])).toEqual([["Example Extension", true], ["Second", false]]);
    stop();
    announce(target, extension().provider, { uuid: "a-third-wallet-uuid" });
    expect(found).toHaveLength(2);
  });

  it("sign in with the same call and the same server check as any BYOW wallet, on the site's chain", async () => {
    const ext = extension();
    const challenge = newChallenge();
    const w = new ByowWallet(injectedCarrier(ext.provider as never, "Example", { origin: () => SITE }), { profiles: [xrpl, evmVerified({ origin: SITE })] });
    const a = await w.connect({ chains: ["xrpl:0", CHAIN, "eip155:1"], challenge });
    expect(a).toMatchObject({ chain: CHAIN, address: ME });
    expect(await verifyAccount(a, { profiles: [evmVerified({ origin: SITE })], chains: [CHAIN], challenge })).toMatchObject({ ok: true, address: ME });
    expect(ext.calls).toEqual(["eth_requestAccounts", "eth_chainId", "wallet_switchEthereumChain", "eth_chainId", "personal_sign"]);
    expect(w.lastInfo).toMatchObject({ carrier: "page", origin: null, manifest: { name: "Example" } });
  });

  it("are offered a chain they do not know: the XRPL EVM and Flare out of the box, others when the site describes them", async () => {
    const ext = extension({ knows: ["0x1"] });
    await through(ext.provider).request("personal_sign", { chain: CHAIN, message: "hi" });
    expect(ext.added()).toEqual({ chainId: "0x161c28", chainName: "XRPL EVM Testnet", nativeCurrency: { name: "XRP", symbol: "XRP", decimals: 18 }, rpcUrls: ["https://rpc.testnet.xrplevm.org"], blockExplorerUrls: ["https://explorer.testnet.xrplevm.org"] });
    expect(ext.chainId()).toBe("0x161c28");
    await expect(through(extension({ knows: ["0x1"] }).provider).request("personal_sign", { chain: "eip155:999", message: "hi" })).rejects.toMatchObject({ code: "unsupported_chain" });
    const custom = new ByowWallet(injectedCarrier(extension({ knows: ["0x1"] }).provider as never, "E", { origin: () => SITE, chains: { "eip155:999": { name: "Mine", coin: "M", rpc: "https://mine.example" } } }), { profiles: [evmVerified({ origin: SITE })] });
    await expect(custom.request("personal_sign", { chain: "eip155:999", message: "hi" })).resolves.toMatchObject({ address: ME });
  });

  it("never sign or send on the wrong chain: one that only pretends to switch is refused", async () => {
    const ext = extension({ overrides: { wallet_switchEthereumChain: () => null } });
    await expect(through(ext.provider).request("eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP, value: 1n } })).rejects.toMatchObject({ code: "unsupported_chain" });
    expect(ext.calls).not.toContain("eth_sendTransaction");
  });

  it("send, sign and sign typed data, and a payment is marked as not yet shown by the chain", async () => {
    const send = vi.fn((_p: any[]) => "0x" + "AB".repeat(32));
    const ext = extension({ chainId: "0x161c28", overrides: { eth_sendTransaction: send } });
    const w = through(ext.provider);
    await expect(w.request("eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP, value: 5n } })).resolves.toEqual({ hash: "0x" + "ab".repeat(32), submitted: true, verified: false });
    expect(send.mock.calls[0]![0]).toEqual([{ to: SHOP, value: "0x5", from: ME }]);
    await expect(w.request("personal_sign", { chain: CHAIN, message: "gm" })).resolves.toMatchObject({ address: ME });
    await expect(w.request("eth_signTypedData_v4", { chain: CHAIN, typedData })).resolves.toMatchObject({ address: ME });
    await expect(w.request("personal_sign", { chain: CHAIN, message: "gm", account: SHOP })).rejects.toMatchObject({ code: "wrong_account" });
  });

  it("are believed no more than anyone else: a signature by another key is refused", async () => {
    const liar = extension({ overrides: { eth_requestAccounts: () => [SHOP] } });
    await expect(through(liar.provider).connect({ chains: [CHAIN], challenge: newChallenge() })).rejects.toMatchObject({ code: "invalid_response" });
    for (const answer of [null, [], ["x"], "0x12"]) await expect(through(extension({ overrides: { eth_requestAccounts: () => answer } }).provider).connect({ chains: [CHAIN] }), JSON.stringify(answer)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("their errors mean what they mean everywhere else, and their text stays with them", async () => {
    const cases: [unknown, string][] = [[failure(4001), "user_rejected"], [failure(4100), "site_not_allowed"], [failure(4200), "unsupported_method"], [failure(-32002), "busy"], [failure(-32603), "internal"], [new Error("boom"), "internal"], ["a string", "internal"], [null, "internal"]];
    for (const [thrown, code] of cases) {
      const ext = extension({ chainId: "0x161c28", overrides: { personal_sign: () => { throw thrown; } } });
      const e = (await through(ext.provider).request("personal_sign", { chain: CHAIN, message: "hi" }).catch((x: unknown) => x)) as ByowError;
      expect(e, String(code)).toMatchObject({ code });
      expect(e.message).not.toMatch(/secret|boom/);
    }
    const no = extension({ overrides: { wallet_switchEthereumChain: () => { throw failure(4001); } } });
    await expect(through(no.provider).request("personal_sign", { chain: CHAIN, message: "hi" })).rejects.toMatchObject({ code: "user_rejected" });
    expect(no.calls).not.toContain("wallet_addEthereumChain"); // a no is a no
  });

  it("handle one request at a time", async () => {
    let release!: () => void;
    const ext = extension({ chainId: "0x161c28", overrides: { eth_requestAccounts: () => new Promise((r) => (release = () => r([ME]))) } });
    const w = through(ext.provider);
    const first = w.connect({ chains: [CHAIN] });
    await expect(w.connect({ chains: [CHAIN] })).rejects.toMatchObject({ code: "busy" });
    release();
    await expect(first).resolves.toMatchObject({ address: ME });
    const second = w.connect({ chains: [CHAIN] }); // and is free again
    release();
    await expect(second).resolves.toMatchObject({ address: ME });
  });
});
