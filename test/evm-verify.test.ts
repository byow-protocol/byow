// What a site believes about an EVM wallet, and what it does not: sign-in, signatures, signed transactions, payments.
import { privateKeyToAccount } from "viem/accounts";
import { parseSiweMessage, validateSiweMessage } from "viem/siwe";
import { verifyMessage } from "ethers";
import { describe, expect, it, vi } from "vitest";
import { isRevert } from "../src/evm/rpc.js";
import { rpcNetwork } from "../src/evm/signer.js";
import { SIGNATURE_VALIDATOR } from "../src/evm/validator.js";
import { hashMessage, toHex } from "../src/evm/encoding.js";
import { tokenTransfer, type EvmTx } from "../src/evm/profile.js";
import { checkPayment, checkSignedTx, evmVerified, hashTypedData, verifySignIn, verifySignature, type PaymentExpectation } from "../src/evm/verify.js";
import { signInText } from "../src/signin.js";
import { verifyAccount } from "../src/index.js";
import { CHAIN, KEY, ME, NONCE, OTHER, OTHER_KEY, SHOP, SITE, TOKEN, chainOf } from "./support/evm.js";

const me = privateKeyToAccount(KEY);
const other = privateKeyToAccount(OTHER_KEY);
const ISSUED = "2026-12-16T10:00:00.000Z";
const NOW = Date.parse(ISSUED) + 5000;
const text = (over: object = {}) => signInText({ origin: SITE, blockchain: "Ethereum", address: ME, reference: "1449000", challenge: NONCE, issuedAt: ISSUED, ...over });
const want = (over: object = {}) => ({ origin: SITE, chain: CHAIN, challenge: NONCE, now: NOW, ...over });
const proof = async (message = text(), by = me) => ({ message, signature: await by.signMessage({ message }) });

describe("verifySignIn", () => {
  it("proves an address with no chain to ask, and says it was the address's own key", async () => {
    expect(await verifySignIn(await proof(), want())).toEqual({ ok: true, address: ME, by: "key", iat: Math.floor(Date.parse(ISSUED) / 1000) });
  });

  it("is Sign-In with Ethereum: servers that already check it accept the same proof, unchanged", async () => {
    const p = await proof();
    const parsed = parseSiweMessage(p.message);
    expect(parsed).toMatchObject({ domain: "site.example", address: ME, uri: SITE, version: "1", chainId: 1449000, nonce: NONCE });
    expect(parsed.issuedAt?.toISOString()).toBe(ISSUED);
    expect(validateSiweMessage({ message: parsed, domain: "site.example", nonce: NONCE, address: ME as never })).toBe(true);
    expect(verifyMessage(p.message, p.signature)).toBe(ME);
  });

  it("refuses another origin, chain or nonce, a stale proof, and one with no nonce to check against", async () => {
    const p = await proof();
    for (const over of [{ origin: "https://evil.example" }, { origin: "http://site.example" }, { chain: "eip155:1440000" }, { challenge: "othernonce123" }, { now: NOW + 3_600_000 }, { challenge: undefined }, { challenge: "" }]) {
      expect((await verifySignIn(p, want(over))).ok, JSON.stringify(over)).toBe(false);
    }
  });

  it("SECURITY: a stranger's signature over a perfect text for your address is not you", async () => {
    expect(await verifySignIn(await proof(text(), other), want())).toMatchObject({ ok: false, reason: expect.stringMatching(/not signed by this address's own key/) });
  });

  it("refuses a text edited after it was signed, even into what the verifier expects", async () => {
    const p = await proof(text({ origin: "https://evil.example" }));
    expect((await verifySignIn({ ...p, message: text() }, want())).ok).toBe(false);
  });

  it("never throws at what a visitor sends", async () => {
    const good = await proof();
    for (const junk of [null, undefined, 5, "x", [], {}, { message: 5 }, { message: "x", signature: "0x" }, { ...good, signature: "0x1234" }, { ...good, signature: "nope" }, { ...good, signature: undefined }, { ...good, message: "a\n" + ME }, { message: "\n\n", signature: good.signature }]) {
      expect((await verifySignIn(junk, want())).ok, JSON.stringify(junk)).toBe(false);
    }
  });
});

describe("smart accounts: only the chain can say", () => {
  const signature = ("0x" + "ab".repeat(100)) as `0x${string}`; // not a key's signature at all
  const yes = (over: object = {}) => chainOf(CHAIN, { eth_call: "0x01", ...over });

  it("asks the account's contract, on the right chain, with the validator in front of the question", async () => {
    const rpc = yes();
    expect(await verifySignature(SHOP, hashMessage("hi"), signature, { chain: CHAIN, rpc })).toEqual({ ok: true, by: "contract" });
    expect(rpc.calls.map((c) => c.method)).toEqual(["eth_chainId", "eth_call"]);
    const [call, block] = rpc.calls[1]!.params;
    expect(block).toBe("latest");
    expect(call.to).toBeUndefined(); // nothing is deployed: the code travels with the question
    expect(call.data.startsWith(SIGNATURE_VALIDATOR)).toBe(true);
    const args = call.data.slice(SIGNATURE_VALIDATOR.length);
    expect(args.length % 64).toBe(0);
    expect(args.slice(24, 64)).toBe(SHOP.slice(2).toLowerCase());
    expect("0x" + args.slice(64, 128)).toBe(toHex(hashMessage("hi")));
    expect(args.slice(192)).toContain("ab".repeat(100));
  });

  it("a no, a revert, or anything but a clean yes is a no", async () => {
    const say = (eth_call: unknown) => verifySignature(SHOP, hashMessage("hi"), signature, { chain: CHAIN, rpc: yes({ eth_call }) });
    // The usual cause is a smart account that is not on this chain, so the answer names the chain and does not only blame the signature.
    expect(await say("0x00")).toEqual({ ok: false, reason: `not signed by this address's own key, and no contract at it on ${CHAIN} accepts the signature` });
    for (const answer of ["0x00", "0x", "0x02", "0x0100", null, 1, true, "0x" + "00".repeat(31) + "02"]) expect((await say(answer)).ok, String(answer)).toBe(false);
    expect((await say("0x" + "00".repeat(31) + "01")).ok).toBe(true); // some nodes pad to a word
    for (const e of [Object.assign(new Error("execution reverted"), { code: 3 }), new Error("execution reverted: nope"), new Error("wrapped", { cause: { code: 3 } })]) expect((await say(() => Promise.reject(e))).ok, String(e)).toBe(false);
  });

  it("a node that cannot be asked is an error, not a verdict", async () => {
    const down = yes({ eth_call: () => Promise.reject(new Error("rate limited")) });
    await expect(verifySignature(SHOP, hashMessage("hi"), signature, { chain: CHAIN, rpc: down })).rejects.toThrow("rate limited");
  });

  it("SECURITY: a node for another chain is refused: the same address can belong to someone else there", async () => {
    const wrong = chainOf("eip155:1", { eth_call: "0x01" });
    await expect(verifySignature(SHOP, hashMessage("hi"), signature, { chain: CHAIN, rpc: wrong })).rejects.toThrow(/answers for chain 1/);
    expect(wrong.calls.map((c) => c.method)).toEqual(["eth_chainId"]);
  });

  it("takes one endpoint, one per chain, or a function, and says when there is none", async () => {
    const rpc = yes();
    for (const source of [rpc, { [CHAIN]: rpc }, (c: string) => (c === CHAIN ? rpc : undefined)]) expect((await verifySignature(SHOP, hashMessage("hi"), signature, { chain: CHAIN, rpc: source })).ok).toBe(true);
    for (const source of [undefined, { "eip155:1": rpc }, () => undefined]) expect(await verifySignature(SHOP, hashMessage("hi"), signature, { chain: CHAIN, rpc: source as never })).toMatchObject({ ok: false, reason: expect.stringContaining("pass { rpc }") });
  });

  it("an account with a key never touches the chain, even when one is given", async () => {
    const rpc = yes();
    expect(await verifySignature(ME, hashMessage("hi"), await me.signMessage({ message: "hi" }), { chain: CHAIN, rpc })).toEqual({ ok: true, by: "key" });
    expect(rpc.calls).toEqual([]);
  });

  it("over HTTP: asks with JSON-RPC, tells a revert from a node that is down", async () => {
    const reply = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    const http = (answer: () => Response) => vi.stubGlobal("fetch", vi.fn(async (_u: string, init: RequestInit) => (JSON.parse(String(init.body)).method === "eth_chainId" ? reply(200, { jsonrpc: "2.0", id: 1, result: "0x161c28" }) : answer())));
    const run = () => verifySignature(SHOP, hashMessage("hi"), signature, { chain: CHAIN, rpc: "https://rpc.example" });
    try {
      http(() => reply(200, { jsonrpc: "2.0", id: 1, result: "0x01" }));
      expect((await run()).ok).toBe(true);
      http(() => reply(200, { jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted" } }));
      expect((await run()).ok).toBe(false);
      for (const broken of [() => reply(502, "<html>bad gateway</html>"), () => reply(200, "not json"), () => reply(200, {}), () => reply(429, { jsonrpc: "2.0", id: 1, error: { code: -32005, message: "limit exceeded" } })]) {
        http(broken);
        await expect(run()).rejects.toThrow();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("checkSignedTx", () => {
  const asked: EvmTx = { to: SHOP, value: "0xde0b6b3a7640000" };
  const signed = (over: object = {}, by = me) => by.signTransaction({ type: "eip1559", chainId: 1449000, nonce: 7, gas: 21000n, maxFeePerGas: 9n, maxPriorityFeePerGas: 1n, to: SHOP as never, value: 10n ** 18n, ...over } as never);
  const check = async (over: object = {}, req: EvmTx = asked, o: object = {}) => checkSignedTx(req, await signed(over), { chain: CHAIN, ...o });

  it("accepts what was asked, with the wallet's nonce, gas and fees, and proves who signed", async () => {
    expect(await check()).toMatchObject({ ok: true, from: ME, hash: expect.stringMatching(/^0x[0-9a-f]{64}$/), tx: { nonce: 7n } });
    expect(await check({}, asked, { account: ME.toLowerCase() })).toMatchObject({ ok: true });
    expect(await check({}, { ...asked, to: SHOP.toLowerCase() })).toMatchObject({ ok: true }); // the same address, however it is spelled
    expect(await check({}, { to: SHOP, value: 10n ** 18n } as never)).toMatchObject({ ok: true }); // the request as the site wrote it
  });

  it("refuses any change to what it means", async () => {
    const changes: [object, RegExp][] = [
      [{ to: OTHER }, /changed to/],
      [{ to: undefined, data: "0x00" }, /changed to/],
      [{ value: 10n ** 18n + 1n }, /changed value/],
      [{ value: 0n }, /changed value/],
      [{ data: "0xdeadbeef" }, /changed data/],
      [{ chainId: 1 }, /different chain/],
      [{ accessList: [{ address: SHOP, storageKeys: [] }] }, /changed accessList/],
    ];
    for (const [over, reason] of changes) expect(await check(over), JSON.stringify(over, (_k, v) => (typeof v === "bigint" ? String(v) : v))).toMatchObject({ ok: false, reason: expect.stringMatching(reason) });
    expect(await check({ value: 5n }, { to: SHOP })).toMatchObject({ ok: false }); // the site asked for no value at all
  });

  it("holds a fee, gas limit or nonce the site chose to what it chose", async () => {
    for (const [k, v] of [["gas", "0x5209"], ["nonce", "0x8"], ["maxFeePerGas", "0xa"], ["maxPriorityFeePerGas", "0x2"], ["type", "0x0"], ["gasPrice", "0x9"]]) {
      expect(await check({}, { ...asked, [k!]: v }), k).toMatchObject({ ok: false, reason: `the wallet changed ${k}` });
    }
    expect((await check({}, { ...asked, gas: "0x5208", nonce: "0x7", maxFeePerGas: "0x9", type: "0x2", chainId: "0x161c28" })).ok).toBe(true);
  });

  it("refuses another account, junk, and a request field it has never heard of", async () => {
    expect(await check({}, asked, { account: OTHER })).toMatchObject({ ok: false, reason: "signed by a different account" });
    expect(await check({}, { ...asked, from: OTHER })).toMatchObject({ ok: false, reason: "signed by a different account" });
    expect(await check({}, { ...asked, authorizationList: [] } as never)).toMatchObject({ ok: false, reason: "the wallet dropped authorizationList" });
    for (const junk of ["", "0x", "0x02", "zz", "0xc0", null]) expect(checkSignedTx(asked, junk as never, { chain: CHAIN }).ok, String(junk)).toBe(false);
  });
});

describe("checkPayment: the chain is the only thing believed", () => {
  const HASH = "0x" + "ab".repeat(32);
  const receipt = (over: object = {}) => ({ status: "0x1", blockNumber: "0x64", transactionHash: HASH, logs: [], ...over });
  const tx = (over: object = {}) => ({ from: ME.toLowerCase(), to: SHOP.toLowerCase(), value: "0xde0b6b3a7640000", ...over });
  const pay = (o: { receipt?: object | null; tx?: object | null; head?: string } = {}, over: Partial<PaymentExpectation> = {}) =>
    checkPayment(HASH, { chain: CHAIN, from: ME, to: SHOP, amount: 10n ** 18n, rpc: chainOf(CHAIN, { eth_getTransactionReceipt: o.receipt === undefined ? receipt() : o.receipt, eth_getTransactionByHash: o.tx === undefined ? tx() : o.tx, eth_blockNumber: o.head ?? "0x66" }), ...over });

  it("accepts the chain's coin, and counts confirmations", async () => {
    expect(await pay()).toEqual({ ok: true, hash: HASH, blockNumber: 100, confirmations: 3 });
    expect((await pay({}, { confirmations: 3 })).ok).toBe(true);
    expect(await pay({}, { confirmations: 4 })).toMatchObject({ ok: false, pending: true, reason: "3 of 4 confirmations" });
  });

  it("says when to ask again, and when not to", async () => {
    expect(await pay({ receipt: null })).toMatchObject({ ok: false, pending: true });
    expect(await pay({ receipt: receipt({ status: "0x0" }) })).toMatchObject({ ok: false, pending: false, reason: "the transaction failed" });
  });

  it("SECURITY: refuses somebody else's payment, another shop's, and another amount, over or under", async () => {
    for (const over of [{ from: OTHER }, { to: OTHER }, { to: null }, { value: "0xde0b6b3a7640001" }, { value: "0x0" }]) expect(await pay({ tx: tx(over) }), JSON.stringify(over)).toMatchObject({ ok: false, pending: false });
  });

  const topic = (a: string) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
  const transfer = (over: object = {}) => ({ address: TOKEN, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", topic(ME), topic(SHOP)], data: "0x" + (5_000_000n).toString(16).padStart(64, "0"), ...over });
  const token = (logs: object[]) => pay({ receipt: receipt({ logs }) }, { token: TOKEN, amount: 5_000_000n });

  it("accepts a token payment by the record it leaves, so a smart account's counts too", async () => {
    expect((await token([transfer()])).ok).toBe(true);
    expect((await token([transfer({ address: OTHER }), transfer()])).ok).toBe(true); // among others
  });

  it("SECURITY: refuses a worthless token's transfer, another event, other people's, and other amounts", async () => {
    const t = transfer();
    const bad: object[] = [
      transfer({ address: OTHER }), // anyone can deploy a contract that says "Transfer"
      transfer({ topics: [topic(ME), t.topics[1], t.topics[2]] }),
      transfer({ topics: [t.topics[0], topic(OTHER), t.topics[2]] }),
      transfer({ topics: [t.topics[0], t.topics[1], topic(OTHER)] }),
      transfer({ topics: [...t.topics, topic(ME)] }), // four topics is an NFT, whose last one is an id and not an amount
      transfer({ data: "0x" + (4_999_999n).toString(16).padStart(64, "0") }),
      transfer({ data: "0x" }),
      transfer({ removed: true }), // reorganised away
      {},
    ];
    for (const log of bad) expect((await token([log])).ok, JSON.stringify(log)).toBe(false);
    expect((await token([])).ok).toBe(false);
  });

  it("refuses a node for another chain, one that answers about another transaction, and a question with a hole in it", async () => {
    await expect(pay({}, { rpc: chainOf("eip155:1") })).rejects.toThrow(/answers for chain 1/);
    await expect(pay({ receipt: receipt({ transactionHash: "0x" + "cd".repeat(32) }) })).rejects.toThrow(/another transaction/);
    for (const over of [{ from: undefined }, { to: "shop" }, { amount: 0n }, { amount: 5 }, { token: "0x12" }, { rpc: {} }]) await expect(pay({}, over as never), JSON.stringify(Object.keys(over))).rejects.toThrow(TypeError);
    expect((await checkPayment("0x12", { chain: CHAIN, from: ME, to: SHOP, amount: 1n, rpc: chainOf(CHAIN) })).ok).toBe(false);
  });
});

describe("evmVerified", () => {
  const profile = evmVerified({ origin: SITE });
  const fresh = () => text({ issuedAt: new Date().toISOString() });
  const invalid = expect.objectContaining({ code: "invalid_response" });
  const run = (method: string, result: unknown, params: Record<string, unknown>, p = profile) => p.parseResult(method, result, { chain: CHAIN, ...params }) as Promise<any>;

  it("passes a verified sign-in through, and drops a proof nobody asked for", async () => {
    const p = await proof(fresh());
    await expect(run("eip155_connect", { address: ME.toLowerCase(), proof: p }, { challenge: NONCE })).resolves.toEqual({ address: ME, proof: p });
    await expect(run("eip155_connect", { address: ME, proof: p }, {})).resolves.toEqual({ address: ME });
  });

  it("refuses a proof for another account than the one returned, for another site, and a challenge with no proof", async () => {
    const p = await proof(fresh());
    await expect(run("eip155_connect", { address: OTHER, proof: p }, { challenge: NONCE })).rejects.toThrow(invalid);
    await expect(run("eip155_connect", { address: ME, proof: p }, { challenge: NONCE }, evmVerified({ origin: "https://other.example" }))).rejects.toThrow(invalid);
    await expect(run("eip155_connect", { address: ME }, { challenge: NONCE })).rejects.toThrow(invalid);
  });

  it("checks a message signature and a typed data signature against what was asked and who was asked", async () => {
    const signature = await me.signMessage({ message: "hello" });
    await expect(run("personal_sign", { address: ME, signature }, { message: "hello" })).resolves.toEqual({ address: ME, signature });
    await expect(run("personal_sign", { address: ME, signature }, { data: toHex(new TextEncoder().encode("hello")) })).resolves.toBeDefined(); // the same bytes
    await expect(run("personal_sign", { address: ME, signature }, { message: "hullo" })).rejects.toThrow(invalid);
    await expect(run("personal_sign", { address: OTHER, signature }, { message: "hello" })).rejects.toThrow(invalid);
    await expect(run("personal_sign", { address: ME, signature }, { message: "hello", account: OTHER })).rejects.toThrow(invalid);

    const typedData = { domain: { name: "A", chainId: 1449000 }, types: { T: [{ name: "x", type: "uint256" }] }, primaryType: "T", message: { x: "5" } };
    const sig = await me.signTypedData(typedData as never);
    await expect(run("eth_signTypedData_v4", { address: ME, signature: sig }, { typedData })).resolves.toMatchObject({ address: ME });
    await expect(run("eth_signTypedData_v4", { address: ME, signature: sig }, { typedData: { ...typedData, message: { x: "6" } } })).rejects.toThrow(invalid);
    expect(await verifySignature(ME, hashTypedData(typedData), sig, { chain: CHAIN })).toEqual({ ok: true, by: "key" }); // as a server would, from the object it sent
  });

  it("checks a signed transaction, and says plainly when there was none to check", async () => {
    const raw = await me.signTransaction({ type: "eip1559", chainId: 1449000, nonce: 7, gas: 21000n, maxFeePerGas: 9n, maxPriorityFeePerGas: 1n, to: SHOP as never, value: 5n });
    const { hash } = checkSignedTx({ to: SHOP, value: "0x5" }, raw, { chain: CHAIN }) as { hash: string };
    const params = { tx: { to: SHOP, value: "0x5" }, account: ME };
    await expect(run("eth_sendTransaction", { hash, submitted: true, raw }, params)).resolves.toEqual({ hash, submitted: true, raw, verified: true });
    await expect(run("eth_sendTransaction", { hash, submitted: true }, params)).resolves.toEqual({ hash, submitted: true, verified: false });
    await expect(run("eth_sendTransaction", { hash, submitted: false }, params)).rejects.toThrow(invalid); // neither sent nor returned
    await expect(run("eth_sendTransaction", { hash: "0x" + "00".repeat(32), submitted: true, raw }, params)).rejects.toThrow(/hash/);
    await expect(run("eth_sendTransaction", { hash, submitted: true, raw }, { ...params, tx: { to: SHOP, value: "0x6" } })).rejects.toThrow(/changed value/);
    await expect(run("eth_sendTransaction", { hash, submitted: true, raw }, { ...params, account: OTHER })).rejects.toThrow(invalid);
  });

  it("is the server's check too, through verifyAccount", async () => {
    const account = { chain: CHAIN, address: ME, proof: await proof(fresh()) };
    const o = { profiles: [profile], chains: [CHAIN], challenge: NONCE };
    expect(await verifyAccount(account, o)).toMatchObject({ ok: true, chain: CHAIN, address: ME });
    expect((await verifyAccount({ ...account, address: OTHER }, o)).ok).toBe(false);
    expect((await verifyAccount({ ...account, chain: "eip155:1" }, { ...o, chains: [CHAIN, "eip155:1"] })).ok).toBe(false); // the text names its chain
  });
});

it("tokenTransfer writes the call viem and ethers write", async () => {
  const { encodeFunctionData, erc20Abi } = await import("viem");
  expect(tokenTransfer(TOKEN, SHOP, 5_000_000n)).toEqual({ to: TOKEN, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [SHOP as never, 5_000_000n] }) });
  for (const args of [["nope", SHOP, 1n], [TOKEN, "nope", 1n], [TOKEN, SHOP, -1n], [TOKEN, SHOP, 1n << 256n]] as [string, string, bigint][]) expect(() => tokenTransfer(...args)).toThrow(expect.objectContaining({ code: "bad_params" }));
});

describe("what a node's words mean", () => {
  it("a node that is out of breath has not said anything about a signature, whatever the client makes of it", () => {
    // As ethers wraps a rate limit: its own message says "revert", and what the node said is inside.
    const limited = Object.assign(new Error("missing revert data (action=\"call\")"), { code: "CALL_EXCEPTION", info: { error: { code: 429, message: "Too Many Requests" } } });
    const reverted = Object.assign(new Error("missing revert data (action=\"call\")"), { code: "CALL_EXCEPTION", info: { error: { code: 3, message: "execution reverted" } } });
    expect([isRevert(limited), isRevert(reverted), isRevert(new Error("execution reverted")), isRevert({ cause: { code: 3 } }), isRevert(new Error("timeout")), isRevert(null)]).toEqual([false, true, true, true, false, false]);
  });

  it("the older kind of transaction pays all of its gas price, so it gets today's price and not a maximum", async () => {
    const rpc = chainOf(CHAIN, { eth_getTransactionCount: "0x7", eth_estimateGas: "0x5208", eth_getBlockByNumber: { baseFeePerGas: "0x4a817c800" }, eth_maxPriorityFeePerGas: "0x3b9aca00", eth_gasPrice: "0x4e3b29200" });
    const fill = (type?: string) => rpcNetwork(rpc).fill(CHAIN, { from: ME, to: SHOP, ...(type ? { type } : {}) });
    expect(await fill()).toEqual({ nonce: 7n, gas: 21_000n, maxFeePerGas: 41_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
    for (const type of ["0x0", "0x1"]) expect(await fill(type)).toEqual({ nonce: 7n, gas: 21_000n, gasPrice: 21_000_000_000n });
  });
});
