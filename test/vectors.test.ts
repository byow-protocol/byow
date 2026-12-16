// The test vectors printed in SPEC Appendix D. They are there so an implementation in another language can
// check itself byte for byte; this file is what keeps the spec's copies true. If one of these fails, the wire
// changed: that is a decision, not a fix.

import fs from "node:fs";
import { verifyMessage } from "viem";
import { describe, expect, it } from "vitest";
import { Wallet } from "xrpl";
import { BITCOIN } from "../src/bitcoin/profile.js";
import { keySigner as bitcoinSigner } from "../src/bitcoin/signer.js";
import { bitcoinVerified } from "../src/bitcoin/verify.js";
import { bitcoinHandlers } from "../src/bitcoin/wallet.js";
import { keySigner as evmSigner } from "../src/evm/signer.js";
import { evmVerified } from "../src/evm/verify.js";
import { evmHandlers } from "../src/evm/wallet.js";
import { open, seal } from "../src/link.js";
import { encodeSeed, seedSigner } from "../src/stellar/signer.js";
import { stellarVerified } from "../src/stellar/verify.js";
import { stellarHandlers } from "../src/stellar/wallet.js";
import { combine, createWalletCore } from "../src/wallet/index.js";
import { signInTransaction } from "../src/xrpl/profile.js";
import { verifySignIn } from "../src/xrpl/verify.js";
import { ask, network } from "./support/evm.js";

const STATEMENT = { origin: "https://site.example", chain: "xrpl:1", challenge: "nonce_0123456789abcdef", iat: 1731326400 };

// Both seeds are published examples (the XRPL docs' ed25519 seed, and the genesis passphrase's secp256k1 seed).
const SIGN_IN = [
  {
    key: "ed25519",
    seed: "sEdTM1uX8pu2do5XvTnutH6HsouMaM2",
    address: "rG31cLyErnqeVj2eomEjBZtq7PYaupGYzL",
    publicKey: "EDA57EBBCB502C2009EFE17229E8DC865DCCB192C52D7888D624DC9EBADDB815F0",
    tx_blob:
      "1200032400000000201B000000016840000000000000007321EDA57EBBCB502C2009EFE17229E8DC865DCCB192C52D7888D624DC9EBADDB815F0744082F9524BE35BCB5A0A51B6B3B9480112A04859BB2E1BA6A7171D95F317D9E05A96FE50DBE558878D70DD0CE90E980704AEAC236EA140D6EA80604FACC812F9098114A6070B8A1822E3322676A99F0C804EE2D15B8270F9EA7C0C62796F772F7369676E2D696E7D687B226F726967696E223A2268747470733A2F2F736974652E6578616D706C65222C22636861696E223A227872706C3A31222C226368616C6C656E6765223A226E6F6E63655F30313233343536373839616263646566222C22696174223A313733313332363430307DE1F1",
  },
  {
    key: "secp256k1",
    seed: "snoPBrXtMeMyMHUVTgbuqAfg1SUTb",
    address: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh",
    publicKey: "0330E7FC9D56BB25D6893BA3F317AE5BCF33B3291BD63DB32654A313222F7FD020",
    tx_blob:
      "1200032400000000201B0000000168400000000000000073210330E7FC9D56BB25D6893BA3F317AE5BCF33B3291BD63DB32654A313222F7FD02074473045022100F7F7023D1D48A0DEC6B210DFBCF7B3BA47870DFC8F481064727CD13C3784C31702205A10648C254A61FF1E6E9ED49E500718C961F1C251D991CCBB727392845FEB028114B5F762798A53D543A014CAF8B297CFF8F2F937E8F9EA7C0C62796F772F7369676E2D696E7D687B226F726967696E223A2268747470733A2F2F736974652E6578616D706C65222C22636861696E223A227872706C3A31222C226368616C6C656E6765223A226E6F6E63655F30313233343536373839616263646566222C22696174223A313733313332363430307DE1F1",
  },
];

describe("SPEC Appendix D: the sign-in transaction", () => {
  for (const v of SIGN_IN) {
    it(`${v.key}: the statement signs to the published blob, and the blob verifies`, () => {
      const w = Wallet.fromSeed(v.seed);
      expect([w.classicAddress, w.publicKey]).toEqual([v.address, v.publicKey]);
      expect(w.sign(signInTransaction({ address: v.address, publicKey: v.publicKey }, STATEMENT) as never).tx_blob).toBe(v.tx_blob);
      const at = (STATEMENT.iat + 5) * 1000;
      expect(verifySignIn(v.tx_blob, { origin: STATEMENT.origin, chain: STATEMENT.chain, challenge: STATEMENT.challenge, now: at })).toEqual({ ok: true, address: v.address, publicKey: v.publicKey, masterKey: true, iat: STATEMENT.iat });
    });
  }
});

describe("SPEC Appendix D: the sign-in text", () => {
  const spec = fs.readFileSync(new URL("../SPEC.md", import.meta.url), "utf8");
  const key = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";
  const now = () => 1731326400_000;
  const review = { connect: async () => true, sign: async () => true };
  const EVM = "eip155:1440000";
  const STELLAR = "stellar:pubnet";
  const wallet = createWalletCore({
    info: { name: "Vectors", chains: [EVM, STELLAR, BITCOIN] },
    ...combine(
      evmHandlers({ signer: evmSigner("0x" + key, [EVM]), network, review, now }),
      stellarHandlers({ signer: seedSigner(encodeSeed(Uint8Array.from(key.match(/../g)!, (h) => parseInt(h, 16))), [STELLAR]), review, now }),
      bitcoinHandlers({ signer: bitcoinSigner(key, [BITCOIN]), review, now }),
    ),
  });
  const text = (accounts: string, address: string, reference: string) =>
    `site.example wants you to sign in with your ${accounts} account:\n${address}\n\n\nURI: https://site.example\nVersion: 1\nChain ID: ${reference}\nNonce: nonce0123456789abcdef\nIssued At: 2024-11-11T12:00:00.000Z`;
  const VECTORS = [
    {
      method: "eip155_connect", chain: EVM, accounts: "Ethereum", address: "0x2c7536E3605D9C16a7a3D7b1898e529396a65c23", profile: evmVerified,
      signature: "0xf4a792176aa3b7ff2ceda6975884ff702101f951837fc741b216ffbca10b32825b9325f70aba4ad5fcff5f9f6acb9cc95b0145eb2c08846414929426b8105c0f1c",
    },
    {
      method: "stellar_connect", chain: STELLAR, accounts: "Stellar", address: "GCAMRQBP3BJGOCNP6S3CJEWZOJMUB3SRFSNNG3KJ6LPY43QFE2DV2MZ7", profile: stellarVerified,
      signature: "B1RGh1CksSvtiomKfVYt/SfrXhxfFLjAST4HpiDo6k3mTY4VuzqJyrGDcJgfkVLHACntaHAQ3kG5W6y6wvjdCw==",
    },
    {
      method: "bip122_connect", chain: BITCOIN, accounts: "Bitcoin", address: "bc1qnduq8yy8h4nr7g9vuuglzklqatmaquq9ac42k2", profile: bitcoinVerified,
      signature: "smpAkgwRQIhAIaGMGcl8VK//Uof0JjquxTeLhTfOxBC/ONi3UTfGRbLAiAmsl1l620EyNXpvS2z2f2FnUZq6QW5Q0znAz5K5/VnKwEhAk47ga+cIjTK0J1nnOYDXtE5I0fOZM5AX13NNiKKJd5u",
    },
  ];
  it.each(VECTORS)("$accounts: a wallet writes the published text and signature, the spec prints them, and they verify", async (v) => {
    const challenge = "nonce0123456789abcdef";
    const { result } = await ask(wallet, v.method, { chain: v.chain, challenge });
    const proof = { message: text(v.accounts, v.address, v.chain.split(":")[1]!), signature: v.signature };
    expect(result).toMatchObject({ address: v.address, proof });
    for (const printed of [v.address, v.signature]) expect(spec).toContain(printed);
    const profile = v.profile({ origin: "https://site.example", maxAgeSeconds: 1e9 });
    expect(await profile.parseResult(v.method, { address: v.address, proof }, { chain: v.chain, challenge })).toMatchObject({ address: v.address });
  });

  it("the EVM one is the text the spec prints whole, and other people's code agrees", async () => {
    const { address, signature } = VECTORS[0]!;
    expect(spec).toContain("```\n" + text("Ethereum", address, "1440000") + "\n```");
    expect(await verifyMessage({ address: address as never, message: text("Ethereum", address, "1440000"), signature: signature as never })).toBe(true);
  });
});

describe("SPEC Appendix D: a sealed box", () => {
  const key = Uint8Array.from({ length: 32 }, (_, i) => i); // 00 01 .. 1f
  const nonce = Uint8Array.from({ length: 12 }, (_, i) => 0xa0 + i); // a0 a1 .. ab
  const message = { jsonrpc: "2.0", id: "vector", method: "byow_info", params: {} };
  const box = "oKGio6SlpqeoqaqrnToWXiqlcM8BR73xNVTw_FyOMHSwjWAa-W1S6Q2JWSO_EzOXwEZxB33-fad-JeqXIXRkZECgewwgM3h8ngv4zfpSLPsUImuMhp4vpPu_5cI";

  it("a request seals to the published box, and the box opens", async () => {
    expect(await seal(key, "request", message, nonce)).toBe(box);
    expect(await open(key, "request", box)).toEqual(message);
    expect(await open(key, "response", box)).toBeUndefined(); // bound to its direction
  });
});
