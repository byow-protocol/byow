// ByowWallet's own promises, on any carrier and any chain: what is sent is a private copy, connect() picks a chain the wallet
// has, and verifyAccount() is the whole of a server's check.
import { describe, expect, it, vi } from "vitest";
import { Wallet } from "xrpl";
import { ByowError, ByowWallet, newChallenge, verifyAccount, type Account, type CallSpec, type Carrier, type Profile } from "../src/index.js";
import { createWalletCore, type WalletCore } from "../src/wallet/index.js";
import { xrpl } from "../src/xrpl/profile.js";
import { seedSigner } from "../src/xrpl/signer.js";
import { xrplVerified } from "../src/xrpl/verify.js";
import { xrplHandlers } from "../src/xrpl/wallet.js";

const ORIGIN = "https://site.example";
const DEST = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";
const SEED = "sEdTM1uX8pu2do5XvTnutH6HsouMaM2"; // published: holds nothing

const xrplWallet = (chains = ["xrpl:1"]) =>
  createWalletCore({
    info: { name: "W", chains },
    ...xrplHandlers({
      signer: seedSigner(SEED, chains),
      network: { fill: async () => ({ Fee: "12", Sequence: 7, LastLedgerSequence: 5000, ledgerIndex: 4900 }) },
      review: { connect: async () => true, sign: async () => true },
    }),
  });

/** The shortest carrier: straight into a wallet core, with everything the wallet was sent kept in `sent`. */
function direct(core: WalletCore, sent: unknown[] = []): Carrier {
  return {
    kind: "page",
    async call(spec: CallSpec) {
      const req = spec.choose(core.manifest);
      sent.push(req);
      const out = await core.handle({ jsonrpc: "2.0", id: "r1", ...req }, { origin: ORIGIN, originProof: "browser", carrier: "page" });
      const res = out.response as { result?: unknown; error?: { message: string } };
      if (res.error) throw new ByowError(out.code!, res.error.message);
      return { result: res.result, info: { carrier: "page", origin: null, manifest: core.manifest } };
    },
  };
}

describe("what comes back", () => {
  it("the chain is the one that was asked for, whatever a wallet writes in its answer", async () => {
    const loose: Profile = { family: "xrpl", methods: ["xrpl_connect"], connect: "xrpl_connect", validateParams() {}, parseResult: (_m, r) => r };
    const lying: Carrier = { kind: "page", call: async () => ({ result: { address: "a", chain: "eip155:1" }, info: { carrier: "page", origin: null, manifest: null } }) };
    expect(await new ByowWallet(lying, { profiles: [loose] }).connect({ chains: ["xrpl:1"] })).toEqual({ address: "a", chain: "xrpl:1" });
  });
});

describe("what is sent is this SDK's own copy", () => {
  const pay = (over: object = {}) => ({ TransactionType: "Payment", Destination: DEST, Amount: "1000000", ...over });
  const site = (sent: unknown[] = []) => new ByowWallet(direct(xrplWallet(), sent), { profiles: [xrplVerified({ origin: ORIGIN })] });

  it("a field left undefined is a field left out, so an honest signed payment is not refused after the fact", async () => {
    const sent: any[] = [];
    await expect(site(sent).request("xrpl_signTransaction", { chain: "xrpl:1", tx_json: pay({ DestinationTag: undefined, SourceTag: undefined }) })).resolves.toMatchObject({ submitted: false });
    expect(Object.keys(sent[0].params.tx_json)).toEqual(["TransactionType", "Destination", "Amount"]);
  });

  it("a page that goes on editing its object while the user decides changes neither the request nor the check", async () => {
    const sent: any[] = [];
    const tx = pay();
    const p = site(sent).request("xrpl_signTransaction", { chain: "xrpl:1", tx_json: tx });
    tx.Amount = "999";
    await expect(p).resolves.toBeDefined();
    expect(sent[0].params.tx_json.Amount).toBe("1000000");
  });

  it("params JSON cannot express are bad_params here, not a wallet's refusal or a crash later", async () => {
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    for (const bad of [{ Amount: 1n }, { Amount: new Date() }, { x: () => 1 }, { x: NaN }, { x: cyc }, { x: new Map() }]) {
      await expect(site().request("xrpl_signTransaction", { chain: "xrpl:1", tx_json: pay(bad) })).rejects.toMatchObject({ code: "bad_params" });
    }
  });

  it("params no wallet would read for their size are refused before a window opens", async () => {
    const sent: unknown[] = [];
    await expect(site(sent).request("xrpl_signTransaction", { chain: "xrpl:1", tx_json: pay({ Memos: [{ Memo: { MemoData: "A".repeat(260 * 1024) } }] }) })).rejects.toMatchObject({ code: "bad_params", message: expect.stringContaining("too large") });
    expect(sent).toEqual([]);
  });
});

/** A made-up second family, so that connect() is tested as what it is: ignorant of chains. */
const other: Profile = {
  family: "other",
  methods: ["other_connect"],
  connect: "other_connect",
  verifies: true,
  validateParams(_m, p) {
    if (p.challenge !== undefined && !/^[A-Za-z0-9]{8,}$/.test(String(p.challenge))) throw new ByowError("bad_params", "challenge");
  },
  parseResult: async (_m, r, p) => {
    const a = r as { address: string; proof?: string };
    if (p.challenge !== undefined && a.proof !== `signed ${String(p.challenge)}`) throw new ByowError("invalid_response", "the proof does not verify");
    return { address: a.address, ...(a.proof ? { proof: a.proof } : {}) };
  },
};
const otherWallet = () => createWalletCore({ info: { name: "O", chains: ["other:1"] }, handlers: { other_connect: (p) => ({ address: "addr-1", ...(p.challenge ? { proof: `signed ${String(p.challenge)}` } : {}) }) } });

describe("connect", () => {
  const profiles = [xrplVerified({ origin: ORIGIN }), other];
  const chains = ["xrpl:0", "other:1", "xrpl:1"];

  it("uses the site's first chain that the wallet has, and says which", async () => {
    const challenge = newChallenge();
    const a = await new ByowWallet(direct(xrplWallet()), { profiles }).connect({ chains, challenge });
    expect(a).toMatchObject({ chain: "xrpl:1", address: Wallet.fromSeed(SEED).classicAddress, proof: expect.any(String) });
    const b = await new ByowWallet(direct(otherWallet()), { profiles }).connect({ chains, challenge });
    expect(b).toEqual({ chain: "other:1", address: "addr-1", proof: `signed ${challenge}` });
    const c = await new ByowWallet(direct(xrplWallet(["xrpl:0", "xrpl:1"])), { profiles }).connect({ chains });
    expect(c.chain).toBe("xrpl:0"); // both would do: the site's order decides
    expect(c.proof).toBeUndefined();
  });

  it("says so, before any request, when the wallet has none of them", async () => {
    const sent: unknown[] = [];
    const w = new ByowWallet(direct(xrplWallet(["xrpl:2"]), sent), { profiles });
    await expect(w.connect({ chains })).rejects.toMatchObject({ code: "unsupported_chain", data: { wallet: ["xrpl:2"], site: chains } });
    expect(sent).toEqual([]);
  });

  it("a carrier with no handshake gets the first chain in the list", async () => {
    const call = vi.fn(async (spec: CallSpec) => ({ result: { address: DEST, publicKey: "ED" + "11".repeat(32) }, info: { carrier: "link" as const, origin: null, manifest: null }, spec }));
    const a = await new ByowWallet({ kind: "link", call }, { profiles }).connect({ chains });
    expect(call.mock.calls[0]![0]).toMatchObject({ method: "xrpl_connect", params: { chain: "xrpl:0" } });
    expect(a.chain).toBe("xrpl:0");
  });

  it("refuses a chain no profile covers, an empty list, and a nonce some listed chain would not take, before opening anything", async () => {
    const call = vi.fn();
    const w = new ByowWallet({ kind: "window", call } as unknown as Carrier, { profiles });
    for (const o of [{ chains: ["eip155:1"] }, { chains: [] }, { chains: ["nonsense"] }, {} as never, { chains, challenge: "has-a-dash" }]) {
      await expect(w.connect(o), JSON.stringify(o)).rejects.toMatchObject({ code: "bad_params" });
    }
    expect(call).not.toHaveBeenCalled();
  });

  it("calls the carrier before anything asynchronous happens, because a popup has to open inside the click", () => {
    const call = vi.fn(() => new Promise<never>(() => {}));
    const w = new ByowWallet({ kind: "window", call } as unknown as Carrier, { profiles });
    void w.connect({ chains });
    expect(call).toHaveBeenCalledTimes(1);
    void w.request("xrpl_connect", { chain: "xrpl:1" });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("an answer that does not verify is an error, and lastInfo stays what it was", async () => {
    const liar = createWalletCore({ info: { name: "L", chains: ["other:1"] }, handlers: { other_connect: () => ({ address: "addr-1", proof: "forged" }) } });
    const w = new ByowWallet(direct(liar), { profiles });
    await expect(w.connect({ chains, challenge: newChallenge() })).rejects.toMatchObject({ code: "invalid_response" });
    expect(w.lastInfo).toBeNull();
  });
});

describe("verifyAccount: the server's one check", () => {
  const challenge = "nonce0123456789abcdef";
  const profiles = [xrplVerified({ origin: ORIGIN }), other];
  const chains = ["xrpl:1", "other:1"];
  const account = (over: object = {}) => new ByowWallet(direct(xrplWallet()), { profiles }).connect({ chains: ["xrpl:1"], challenge }).then((a): Account => JSON.parse(JSON.stringify({ ...a, ...over })));

  it("proves the address, whichever family it is on", async () => {
    const a = await account();
    expect(await verifyAccount(a, { profiles, chains, challenge })).toMatchObject({ ok: true, chain: "xrpl:1", address: a.address, account: { publicKey: a.publicKey } });
    expect(await verifyAccount({ chain: "other:1", address: "addr-9", proof: `signed ${challenge}` }, { profiles, chains, challenge })).toMatchObject({ ok: true, chain: "other:1", address: "addr-9" });
  });

  it("refuses another nonce, another origin, another address, no proof, and things that are not accounts", async () => {
    const a = await account();
    expect((await verifyAccount(a, { profiles, chains, challenge: "othernonce123" })).ok).toBe(false);
    expect((await verifyAccount(a, { profiles: [xrplVerified({ origin: "https://other.example" })], chains: ["xrpl:1"], challenge })).ok).toBe(false);
    expect((await verifyAccount({ ...a, address: DEST }, { profiles, chains, challenge })).ok).toBe(false);
    expect((await verifyAccount({ ...a, proof: undefined }, { profiles, chains, challenge })).ok).toBe(false);
    for (const junk of [null, undefined, "x", 5, [], {}, { chain: 5 }, { chain: "xrpl:1" }]) expect((await verifyAccount(junk, { profiles, chains, challenge })).ok, JSON.stringify(junk)).toBe(false);
  });

  it("SECURITY: the page does not choose the chain: one the site never offered is refused even with a perfect proof", async () => {
    const a = await account();
    expect(await verifyAccount(a, { profiles, chains: ["xrpl:0"], challenge })).toEqual({ ok: false, reason: "not a chain this site accepts" });
  });

  it("SECURITY: somebody else's key cannot claim an address", async () => {
    const attacker = Wallet.generate();
    const core = createWalletCore({
      info: { name: "Evil", chains: ["xrpl:1"] },
      ...xrplHandlers({
        signer: { chains: ["xrpl:1"], getAccount: async () => ({ address: DEST, publicKey: attacker.publicKey }), signTx: async (tx) => attacker.sign(tx as never) },
        network: { fill: async () => ({ Fee: "12", Sequence: 7, LastLedgerSequence: 5000, ledgerIndex: 4900 }) },
        review: { connect: async () => true, sign: async () => true },
      }),
    });
    const { response } = await core.handle({ jsonrpc: "2.0", id: "a", method: "xrpl_connect", params: { chain: "xrpl:1", challenge } }, { origin: ORIGIN, originProof: "browser", carrier: "page" });
    const claim = { chain: "xrpl:1", ...(response as { result: object }).result };
    expect(claim).toMatchObject({ address: DEST });
    expect((await verifyAccount(claim, { profiles, chains, challenge })).ok).toBe(false);
  });

  it("SECURITY: mistakes that would make every claim a login throw instead", async () => {
    const a = await account();
    const missing = { profiles, chains, challenge: undefined as never };
    await expect(verifyAccount(a, missing)).rejects.toThrow(/challenge/); // the nonce had expired, say
    await expect(verifyAccount(a, { ...missing, challenge: "" })).rejects.toThrow(/challenge/);
    await expect(verifyAccount(a, { profiles: [xrpl], chains, challenge })).rejects.toThrow(/does not verify proofs/); // the parse-only profile
    await expect(verifyAccount(a, { profiles: [other], chains, challenge })).rejects.toThrow(/no profile for xrpl:1/);
  });
});
