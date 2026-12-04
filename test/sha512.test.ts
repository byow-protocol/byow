import { createHash, randomBytes } from "node:crypto";
import { hashes } from "xrpl";
import { describe, expect, it } from "vitest";
import { sha512, sha512Half, signedTxId } from "../src/xrpl/sha512.js";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("sha512 (BigInt, for transaction IDs a custom codec cannot hash through xrpl.js)", () => {
  it("matches the standard's published vectors", () => {
    expect(hex(sha512(new Uint8Array()))).toBe(
      "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e",
    );
    expect(hex(sha512(new TextEncoder().encode("abc")))).toBe(
      "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
    );
  });

  it("agrees with node:crypto at every length around the 128-byte block, where padding goes wrong", () => {
    for (let n = 0; n <= 400; n++) {
      const data = randomBytes(n);
      expect(hex(sha512(data)), `length ${n}`).toBe(createHash("sha512").update(data).digest("hex"));
    }
  });

  it("agrees with node:crypto on a large input", () => {
    const data = randomBytes(100_000);
    expect(hex(sha512(data))).toBe(createHash("sha512").update(data).digest("hex"));
  });

  it("the half is the first 32 bytes, and a transaction's ID is the half of TXN-then-blob, as xrpl.js computes it", () => {
    expect(sha512Half("616263")).toBe(createHash("sha512").update("abc").digest("hex").slice(0, 64).toUpperCase());
    // The sign-in transaction from SPEC Appendix D: a real signed blob.
    const blob =
      "1200032400000000201B000000016840000000000000007321EDA57EBBCB502C2009EFE17229E8DC865DCCB192C52D7888D624DC9EBADDB815F0744082F9524BE35BCB5A0A51B6B3B9480112A04859BB2E1BA6A7171D95F317D9E05A96FE50DBE558878D70DD0CE90E980704AEAC236EA140D6EA80604FACC812F9098114A6070B8A1822E3322676A99F0C804EE2D15B8270F9EA7C0C62796F772F7369676E2D696E7D687B226F726967696E223A2268747470733A2F2F736974652E6578616D706C65222C22636861696E223A227872706C3A31222C226368616C6C656E6765223A226E6F6E63655F30313233343536373839616263646566222C22696174223A313733313332363430307DE1F1";
    expect(signedTxId(blob)).toBe(hashes.hashSignedTx(blob));
  });
});
