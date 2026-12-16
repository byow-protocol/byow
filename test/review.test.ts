// What every family's review screen shares: messages as rows, and several families behind one screen.
import { describe, expect, it } from "vitest";
import { combine, createWalletCore, messageRows, type Review } from "../src/wallet/index.js";
import type { XrplReview } from "../src/xrpl/wallet.js";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("messageRows: what the user reads is what they sign", () => {
  it("shows ordinary text as it is, in any language, with its line breaks", () => {
    for (const t of ["hello", "line one\nline two\n\tindented", "こんにちは、世界！", "محفظة", "Plain 😀 text"]) expect(messageRows(bytes(t))).toEqual([{ label: "Message", value: t }]);
  });

  it("spells out characters that cannot be seen or that reorder the rest, and warns", () => {
    const [row] = messageRows(bytes("pay 1‮00 XRP​"));
    expect(row!.value).toBe("pay 1\\u{202e}00 XRP\\u{200b}");
    expect(row!.warn).toMatch(/hidden characters/);
    expect(messageRows(bytes("a\rb"))[0]!.value).toBe("a\\u{d}b"); // a carriage return can overwrite a line
    expect(messageRows(bytes("﻿hi"))[0]!.value).toBe("\\u{feff}hi"); // a byte order mark is signed, so it is shown
  });

  it("shows bytes that are not text as hex, and says it cannot explain them; an empty message says so", () => {
    expect(messageRows(Uint8Array.of(0xff, 0x00, 0x10))).toEqual([{ label: "Data", value: "0xff0010", warn: expect.stringMatching(/not readable/) }]);
    expect(messageRows(new Uint8Array())).toEqual([{ label: "Message", value: "(empty)" }]);
  });
});

describe("combine", () => {
  const set = (family: string) => ({ handlers: { [`${family}_connect`]: () => family }, transactions: { [family]: "*" as const } });

  it("puts several families in one wallet", async () => {
    const core = createWalletCore({ info: { name: "W", chains: ["aaa:1", "bbb:1"] }, ...combine(set("aaa"), set("bbb")) });
    expect(core.manifest.methods).toEqual(["byow_info", "aaa_connect", "bbb_connect"]);
    expect(core.manifest.transactions).toEqual({ aaa: "*", bbb: "*" });
    const out = await core.handle({ jsonrpc: "2.0", id: "1", method: "bbb_connect", params: { chain: "bbb:1" } }, { origin: null, originProof: "none", carrier: "link" });
    expect(out.response).toMatchObject({ result: "bbb" });
  });

  it("refuses two sets that define the same method: one of them would silently lose", () => {
    expect(() => combine(set("aaa"), set("aaa"))).toThrow(/aaa_connect/);
  });
});

it("one Review fits every family's handlers (checked by the compiler)", () => {
  const review: Review = { connect: async () => true, sign: async (v) => v.fee !== "" };
  const asXrpl: XrplReview = review;
  expect(asXrpl).toBe(review);
});
