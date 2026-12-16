// The walk over a serialized transaction has to agree with the codec it protects: whatever the codec reads, it lets through, and what would keep
// the codec busy never gets there.
import { decode, encode } from "xrpl";
import { describe, expect, it } from "vitest";
import { isShallow } from "../src/xrpl/depth.js";
import { checkSignedPayment, checkSignedTx, verifySignIn } from "../src/xrpl/verify.js";
import { random } from "./support/random.js";

const bytes = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));
const A = "rG31cLyErnqeVj2eomEjBZtq7PYaupGYzL";
const B = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";
const USD = { currency: "USD", issuer: B, value: "12.5" };
const HEX = "524C555344000000000000000000000000000000";
const common = { Account: A, Fee: "12", Sequence: 7, LastLedgerSequence: 5000, SigningPubKey: "", Memos: [{ Memo: { MemoType: "AB".repeat(10), MemoData: "CD".repeat(300) } }] };
const bridge = { LockingChainDoor: A, LockingChainIssue: { currency: "XRP" }, IssuingChainDoor: B, IssuingChainIssue: { currency: "USD", issuer: B } };
const TXS: Record<string, object> = {
  "a payment with paths": { TransactionType: "Payment", Destination: B, Amount: USD, SendMax: "5000000", DestinationTag: 1, InvoiceID: "AB".repeat(32), Paths: [[{ account: B }, { currency: "USD", issuer: B }], [{ currency: "XRP" }]] },
  "a payment of a multi-purpose token": { TransactionType: "Payment", Destination: B, Amount: { mpt_issuance_id: "00000012A407AF5856CCF3C42619DAA925813FC955C72983", value: "100" } },
  "a pool of two tokens": { TransactionType: "AMMDeposit", Asset: { currency: "XRP" }, Asset2: { currency: HEX, issuer: B }, Amount: "1000000", Flags: 524288 },
  "a list of signers": { TransactionType: "SignerListSet", SignerQuorum: 2, SignerEntries: [{ SignerEntry: { Account: A, SignerWeight: 1 } }, { SignerEntry: { Account: B, SignerWeight: 1 } }] },
  "a bridge": { TransactionType: "XChainCommit", XChainBridge: bridge, XChainClaimID: "5", Amount: "1000000" },
  "a token with a link": { TransactionType: "NFTokenMint", NFTokenTaxon: 0, URI: "AB".repeat(250), TransferFee: 5 },
  "prices": { TransactionType: "OracleSet", OracleDocumentID: 34, LastUpdateTime: 1729759640, PriceDataSeries: [{ PriceData: { BaseAsset: "XRP", QuoteAsset: "USD", AssetPrice: "2e4", Scale: 2 } }] },
  "an offer to accept": { TransactionType: "NFTokenCancelOffer", NFTokenOffers: ["AB".repeat(32), "CD".repeat(32)] },
};
const blobs = Object.entries(TXS).map(([name, tx]) => [name, encode({ ...common, ...tx } as never)] as const);

describe("isShallow", () => {
  it.each(blobs)("lets %s through", (_name, blob) => {
    expect(isShallow(bytes(blob))).toBe(true);
    expect(isShallow(bytes(blob).slice(0, -1))).toBe(false); // and not a piece of it
  });

  it("never refuses what the codec can read, on thousands of damaged transactions", () => {
    const r = random(7);
    let read = 0;
    for (let i = 0; i < 6000; i++) {
      const b = bytes(r.pick(blobs)[1]);
      for (let n = 1 + r.int(2); n > 0; n--) b[r.int(b.length)] = r.int(256);
      const hex = Buffer.from(b).toString("hex").toUpperCase();
      let canonical = false;
      try {
        canonical = encode(decode(hex) as never) === hex;
      } catch {
        /* the codec cannot read it either */
      }
      if (!canonical) continue;
      read++;
      expect(isShallow(b), hex).toBe(true);
    }
    expect(read).toBeGreaterThan(1500); // most single changes land in an amount or a key, and leave a transaction
  }, 60_000); // six thousand trips through the codec, which take a small machine five seconds. How long the walk itself takes is tested below

  it("counts levels as the ledger does", () => {
    const nested = (n: number) => bytes("EA".repeat(n) + "E1".repeat(n));
    expect([isShallow(nested(10)), isShallow(nested(11)), isShallow(bytes("E1")), isShallow(bytes("EA")), isShallow(new Uint8Array())]).toEqual([true, false, false, false, true]);
  });
});

it("SECURITY: no body a visitor can post keeps the server busy", () => {
  const want = { origin: "https://site.example", chain: "xrpl:1", challenge: "nonce0123456789abcdef" };
  const payment = { account: A, destination: B, amount: "1" };
  for (const body of ["EA".repeat(4096), "EA".repeat(2048), "EA".repeat(2048) + "E1".repeat(2048), "120003" + "F9EA".repeat(1500), "120000" + "EA7D01".repeat(1500), "E020".repeat(2000)]) {
    const t0 = performance.now();
    expect(verifySignIn(body, want).ok).toBe(false);
    expect(checkSignedPayment(body, payment).ok).toBe(false);
    expect(checkSignedTx({ TransactionType: "Payment" }, body).ok).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50); // it took two and a half seconds, and eleven with a little more
  }
});
