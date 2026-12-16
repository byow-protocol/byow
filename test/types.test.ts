// A developer should not have to look up what a method takes or gives. These are checked by `npm run typecheck`; running them only
// shows that the same calls work.
import { describe, expect, expectTypeOf, it } from "vitest";
import { ByowWallet } from "../src/index.js";
import type { BitcoinSendResult } from "../src/bitcoin/profile.js";
import type { EvmSendResult, EvmSignatureResult } from "../src/evm/profile.js";
import { evmVerified } from "../src/evm/verify.js";
import type { StellarSignResult } from "../src/stellar/profile.js";
import type { ConnectResult, SignResult } from "../src/xrpl/profile.js";
import { CHAIN, ME, SHOP, SITE, direct, evmWallet } from "./support/evm.js";

const wallet = () => new ByowWallet(direct(evmWallet().core), { profiles: [evmVerified({ origin: SITE })] });

describe("request() knows its methods", () => {
  it("the result needs no cast, and amounts may be bigints", async () => {
    const paid = await wallet().request("eth_sendTransaction", { chain: CHAIN, account: ME, tx: { to: SHOP, value: 5n, gas: 21000 } });
    expectTypeOf(paid).toEqualTypeOf<EvmSendResult>();
    expect(paid.verified).toBe(true);

    const typed = { domain: { name: "Shop", chainId: 1449000 }, types: { Order: [{ name: "price", type: "uint256" }] }, primaryType: "Order", message: { price: 5n } } as const;
    const signed = await wallet().request("eth_signTypedData_v4", { chain: CHAIN, typedData: typed });
    expectTypeOf(signed).toEqualTypeOf<EvmSignatureResult>();
    expect(signed.address).toBe(ME);
    expect((await wallet().request("personal_sign", { chain: CHAIN, data: Uint8Array.of(1, 2) })).signature).toMatch(/^0x/);
  });

  it("every family's", () => {
    type Request = ByowWallet["request"];
    const request = (() => Promise.resolve()) as unknown as Request; // types only: nothing is asked
    expectTypeOf(request("xrpl_connect", { chain: "xrpl:0", challenge: "x" })).resolves.toEqualTypeOf<ConnectResult>();
    expectTypeOf(request("xrpl_signTransaction", { chain: "xrpl:0", tx_json: { TransactionType: "Payment" } })).resolves.toEqualTypeOf<SignResult>();
    expectTypeOf(request("stellar_signTransaction", { chain: "stellar:pubnet", xdr: "" })).resolves.toEqualTypeOf<StellarSignResult>();
    expectTypeOf(request("bip122_sendTransfer", { chain: "bip122:0", recipients: [{ address: "", amount: 5n }] })).resolves.toEqualTypeOf<BitcoinSendResult>();
  });

  it("a known method asked wrongly does not compile, values of type any included", () => {
    const request = (() => Promise.resolve()) as unknown as ByowWallet["request"];
    const loose = JSON.parse("{}") as any;
    expectTypeOf(request("bip122_sendTransfer", { chain: loose.chain, recipients: [{ address: loose.address, amount: 5n }] })).resolves.toEqualTypeOf<BitcoinSendResult>();
    // @ts-expect-error there is no such param
    void request("eth_sendTransaction", { chain: CHAIN, transaction: {} });
    // @ts-expect-error an amount is not a date
    void request("eth_sendTransaction", { chain: CHAIN, tx: { to: SHOP, value: new Date() } });
  });

  it("one it does not know takes an object, and gives what you say it gives", () => {
    const request = (() => Promise.resolve()) as unknown as ByowWallet["request"];
    expectTypeOf(request("x_custom", { a: 1 })).resolves.toEqualTypeOf<unknown>();
    expectTypeOf(request<{ b: string }>("x_custom", { a: 1 })).resolves.toEqualTypeOf<{ b: string }>();
    expectTypeOf(request<EvmSendResult>("eth_sendTransaction", { chain: CHAIN, tx: {} })).resolves.toEqualTypeOf<EvmSendResult>(); // saying it anyway is fine
  });
});
