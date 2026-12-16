// EVM bytes against two independent implementations, viem and ethers, on random inputs: if ours disagrees with either about a
// hash, an address or a transaction, one of these fails and names the seed.
import { Signature, SigningKey, Transaction, TypedDataEncoder, Wallet, hashMessage as ethersHashMessage, recoverAddress as ethersRecover } from "ethers";
import { getAddress, hashMessage as viemHashMessage, hashTypedData as viemHashTypedData, keccak256, parseTransaction, recoverTransactionAddress, toRlp } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { checksumAddress, decodeTx, fromHex, hashMessage, isAddress, isHex, keccak, looseInteger, parseQuantity, recoverAddress, rlpDecode, rlpEncode, signedTx, toHex, toQuantity, unsignedTx, type FullTx, type Rlp } from "../src/evm/encoding.js";
import { hashTypedData, parseTypedData, typedDataChainId, type TypedData } from "../src/evm/typed-data.js";
import { keyAddress, keySigner } from "../src/evm/signer.js";
import { random, type Random } from "./support/random.js";

const KEY = "0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318"; // published in the web3.js docs: holds nothing
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

describe("addresses", () => {
  it("checksums like EIP-55 says, and like viem does on random addresses", () => {
    for (const a of ["0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359", "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB", "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb"]) expect(checksumAddress(a.toLowerCase())).toBe(a);
    const r = random(1);
    for (let i = 0; i < 200; i++) {
      const a = r.hex(20);
      expect(checksumAddress(a)).toBe(getAddress(a));
    }
  });

  it("verifies a checksum when there is one, and only then", () => {
    const a = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
    for (const ok of [a, a.toLowerCase(), "0x" + a.slice(2).toUpperCase()]) expect(isAddress(ok), ok).toBe(true);
    for (const bad of [a.replace("5aA", "5AA"), a.slice(0, -1) + "D", a.slice(0, -1), a + "0", a.slice(2), "0X" + a.slice(2), "", null, 5, "0x" + "g".repeat(40), a + "\n"]) expect(isAddress(bad), String(bad)).toBe(false);
  });
});

describe("numbers and hex", () => {
  it("reads quantities strictly, the way JSON-RPC writes them", () => {
    for (const [s, n] of [["0x0", 0n], ["0x1", 1n], ["0xff", 255n], ["0xFF", 255n], ["0x" + "f".repeat(64), (1n << 256n) - 1n]] as const) expect(parseQuantity(s)).toBe(n);
    for (const bad of ["0x", "0x00", "0x01", "1", "ff", "", "0x" + "1" + "0".repeat(64), 1, 1n, null, undefined, "0x1 ", "-0x1", "0xg"]) expect(parseQuantity(bad), String(bad)).toBeNull();
    expect(toQuantity(0n)).toBe("0x0");
    expect(toQuantity(1440000n)).toBe("0x15f900");
  });

  it("reads a chain id in whatever form other software sends it", () => {
    for (const v of ["0x15f900", "0x015f900", "1440000", 1440000]) expect(looseInteger(v)).toBe(1440000n);
    for (const v of ["", "0x", "abc", 1.5, NaN, null, {}, "1e6", -1, "-1"]) expect(looseInteger(v), String(v)).toBeNull();
  });

  it("hex is whole bytes with a prefix", () => {
    for (const ok of ["0x", "0x00", "0xAbCd"]) expect(isHex(ok)).toBe(true);
    for (const bad of ["0x0", "00", "0xzz", "", null, "0x00\n", " 0x00"]) expect(isHex(bad), String(bad)).toBe(false);
    expect(isHex("0x" + "00".repeat(10), 9)).toBe(false);
    expect(toHex(fromHex("0x00ff10"))).toBe("0x00ff10");
  });
});

describe("messages and signatures", () => {
  it("hashes a message like viem and ethers, text or bytes", () => {
    const r = random(2);
    for (let i = 0; i < 200; i++) {
      const text = r.text();
      expect(toHex(hashMessage(text))).toBe(viemHashMessage(text));
      const raw = r.bytes(r.int(120));
      expect(toHex(hashMessage(raw))).toBe(ethersHashMessage(raw));
    }
  });

  it("recovers the signer viem and ethers recover, from 27/28 and from 0/1", async () => {
    const r = random(3);
    for (let i = 0; i < 40; i++) {
      const key = r.hex(32);
      const hash = r.bytes(32);
      const sig = new SigningKey(key).sign(hash).serialized;
      const address = new Wallet(key).address;
      expect(keyAddress(key)).toBe(address);
      expect(recoverAddress(hash, fromHex(sig))).toBe(address);
      const low = fromHex(sig);
      low[64]! -= 27;
      expect(recoverAddress(hash, low)).toBe(address);
      // and what our own reference signer makes is what they make
      expect(await keySigner(key).sign(hash, {} as never)).toBe(sig);
    }
  });

  it("gives null, never an exception, for anything that is not a signature", () => {
    const hash = keccak(new Uint8Array());
    const good = fromHex(new SigningKey(KEY).sign(hash).serialized);
    const edit = (f: (b: Uint8Array) => void) => {
      const b = good.slice();
      f(b);
      return b;
    };
    for (const bad of [new Uint8Array(), good.slice(0, 64), edit((b) => (b[64] = 29)), edit((b) => (b[64] = 2)), edit((b) => b.fill(0, 0, 32)), edit((b) => b.fill(0, 32, 64)), edit((b) => b.fill(0xff, 0, 32)), new Uint8Array(65)]) expect(recoverAddress(hash, bad)).toBeNull();
    expect(recoverAddress(new Uint8Array(31), good)).toBeNull();
  });
});

describe("RLP", () => {
  const tree = (r: Random, depth = 0): Rlp => (depth < 3 && r.int(3) === 0 ? Array.from({ length: r.int(5) }, () => tree(r, depth + 1)) : r.bytes(r.pick([0, 1, 1, 2, 20, 32, 54, 55, 56, 57, 255, 256, 300])));
  const viemTree = (x: Rlp): any => (Array.isArray(x) ? x.map(viemTree) : toHex(x));

  it("encodes like viem and reads back what it wrote", () => {
    for (let seed = 0; seed < 300; seed++) {
      const x = tree(random(seed));
      const enc = rlpEncode(x);
      expect(toHex(enc), `seed ${seed}`).toBe(toRlp(viemTree(x)));
      expect(viemTree(rlpDecode(enc)), `seed ${seed}`).toEqual(viemTree(x));
    }
  });

  it("refuses every encoding but the canonical one", () => {
    const bad = {
      "nothing": "0x",
      "a byte under 0x80 with a needless prefix": "0x8101",
      "a long form for a short string": "0xb8020102",
      "a long form for a short list": "0xf8020102",
      "a long form whose length has a leading zero": "0xb90038" + "00".repeat(56),
      "a string shorter than it says": "0x820001".slice(0, -2),
      "a list shorter than it says": "0xc20000".slice(0, -2),
      "bytes after the end": "0x0000",
      "an item that runs past its list": "0xc18200",
      "a length of lengths that overruns": "0xbf" + "ff".repeat(8),
    };
    for (const [why, hex] of Object.entries(bad)) expect(() => rlpDecode(fromHex(hex)), why).toThrow(TypeError);
    let deep: Rlp = [];
    for (let i = 0; i < 12; i++) deep = [deep];
    expect(() => rlpDecode(rlpEncode(deep))).toThrow(TypeError);
  });
});

/** A random transaction, as ours and as viem's. */
function randomTx(r: Random): FullTx {
  const type = r.int(3) as 0 | 1 | 2;
  const accessList = type === 0 ? [] : Array.from({ length: r.int(3) }, () => ({ address: checksumAddress(r.hex(20)), storageKeys: Array.from({ length: r.int(3) }, () => r.hex(32) as string) }));
  const fee = type === 2 ? { maxFeePerGas: r.big(80), maxPriorityFeePerGas: 0n } : { gasPrice: r.big(80) };
  if (type === 2) fee.maxPriorityFeePerGas = (fee.maxFeePerGas as bigint) / BigInt(1 + r.int(5));
  return { type, chainId: r.pick([1n, 14n, 114n, 1440000n, 1449000n, 9007199254740993n]), nonce: r.big(40), gas: r.big(32), to: r.int(5) === 0 ? null : checksumAddress(r.hex(20)), value: r.big(128), data: r.hex(r.pick([0, 1, 4, 68, 300])), accessList, ...fee } as FullTx;
}

describe("transactions", () => {
  const account = privateKeyToAccount(KEY);

  it("serialises, signs and reads back exactly what ethers and viem do, for all three types", async () => {
    for (let seed = 0; seed < 250; seed++) {
      const tx = randomTx(random(seed));
      const theirs = new Transaction();
      Object.assign(theirs, { type: tx.type, chainId: tx.chainId, nonce: Number(tx.nonce), gasLimit: tx.gas, to: tx.to, value: tx.value, data: tx.data, ...(tx.type ? { accessList: tx.accessList } : {}) });
      if (tx.type === 2) Object.assign(theirs, { maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas });
      else theirs.gasPrice = tx.gasPrice!;
      expect(toHex(unsignedTx(tx)), `seed ${seed}`).toBe(theirs.unsignedSerialized);

      const sig = fromHex(new SigningKey(KEY).sign(keccak(unsignedTx(tx))).serialized);
      const raw = signedTx(tx, sig);
      theirs.signature = Signature.from(toHex(sig));
      expect(toHex(raw), `seed ${seed}`).toBe(theirs.serialized);

      const back = decodeTx(raw);
      expect(back, `seed ${seed}`).toEqual({ tx, from: account.address, hash: theirs.hash });
      if (tx.chainId < 2n ** 53n) expect(await recoverTransactionAddress({ serializedTransaction: toHex(raw) as never })).toBe(back.from); // viem reads no larger id
    }
  });

  it("reads what viem signs", async () => {
    const raw = await account.signTransaction({ type: "eip1559", chainId: 1440000, nonce: 3, gas: 21000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n, to: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", value: 10n ** 18n });
    expect(decodeTx(fromHex(raw))).toMatchObject({ from: account.address, hash: keccak256(raw), tx: { chainId: 1440000n, value: 10n ** 18n, data: "0x", to: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" } });
  });

  const base: FullTx = { type: 2, chainId: 1n, nonce: 1n, gas: 21000n, to: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", value: 5n, data: "0x", maxFeePerGas: 9n, maxPriorityFeePerGas: 1n, accessList: [] };
  const sign = (tx: FullTx) => fromHex(new SigningKey(KEY).sign(keccak(unsignedTx(tx))).serialized);
  const reason = (raw: Uint8Array): string => {
    try {
      decodeTx(raw);
      return "accepted";
    } catch (e) {
      expect(e).toBeInstanceOf(TypeError);
      return (e as Error).message;
    }
  };

  it("refuses a malleated signature, which the network would not take", () => {
    const sig = sign(base);
    const s = N - BigInt(toHex(sig.subarray(32, 64)));
    const flipped = sig.slice();
    flipped.set(fromHex("0x" + s.toString(16).padStart(64, "0")), 32);
    flipped[64] = sig[64] === 27 ? 28 : 27;
    expect(recoverAddress(keccak(unsignedTx(base)), flipped)).toBe(account.address); // it is a valid signature by the same key...
    expect(reason(signedTx(base, flipped))).toMatch(/network accepts/); // ...and not a valid transaction
  });

  it("refuses a legacy transaction that is valid on every chain at once", async () => {
    const raw = await account.signTransaction({ type: "legacy", nonce: 0, gas: 21000n, gasPrice: 1n, to: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" }); // no chainId
    expect(parseTransaction(raw).chainId).toBeUndefined();
    expect(reason(fromHex(raw))).toMatch(/not bound to a chain/);
  });

  it("refuses types it cannot read, unsigned transactions, and anything with bytes added, removed or respelled", () => {
    const raw = signedTx(base, sign(base));
    expect(reason(raw)).toBe("accepted");
    expect(reason(new Uint8Array())).not.toBe("accepted");
    expect(reason(Uint8Array.of(4, ...raw.slice(1)))).toMatch(/type/); // EIP-7702: hands the account to other code
    expect(reason(Uint8Array.of(3, ...raw.slice(1)))).toMatch(/type/);
    expect(reason(unsignedTx(base))).toMatch(/not a signed transaction/);
    expect(reason(fromHex(toHex(raw) + "00"))).not.toBe("accepted");
    for (let i = 0; i < raw.length; i++) expect(reason(raw.slice(0, i))).not.toBe("accepted");
    // A number with a leading zero decodes to the same transaction and hashes to another.
    const list = rlpDecode(raw.subarray(1)) as Uint8Array[];
    list[1] = Uint8Array.of(0, 1);
    expect(reason(Uint8Array.of(2, ...rlpEncode(list)))).toMatch(/not canonical/);
  });

  it("any single changed bit changes the signer, the transaction or its validity", () => {
    const raw = signedTx({ ...base, data: "0xdeadbeef" }, sign({ ...base, data: "0xdeadbeef" }));
    const good = decodeTx(raw);
    for (let i = 0; i < raw.length * 8; i++) {
      const b = raw.slice();
      b[i >> 3]! ^= 1 << (i % 8);
      try {
        const d = decodeTx(b);
        expect(d.hash).not.toBe(good.hash);
        expect(d.from === good.from && JSON.stringify(d.tx, big) === JSON.stringify(good.tx, big), `bit ${i}`).toBe(false);
      } catch (e) {
        expect(e).toBeInstanceOf(TypeError);
      }
    }
  });
});
const big = (_k: string, v: unknown) => (typeof v === "bigint" ? `${v}n` : v);

describe("typed data (EIP-712)", () => {
  const mail: TypedData = {
    types: { Person: [{ name: "name", type: "string" }, { name: "wallet", type: "address" }], Mail: [{ name: "from", type: "Person" }, { name: "to", type: "Person" }, { name: "contents", type: "string" }] },
    primaryType: "Mail",
    domain: { name: "Ether Mail", version: "1", chainId: 1, verifyingContract: "0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC" },
    message: { from: { name: "Cow", wallet: "0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826" }, to: { name: "Bob", wallet: "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB" }, contents: "Hello, Bob!" },
  };

  it("hashes the standard's own example to the standard's own hash", () => {
    expect(toHex(hashTypedData(parseTypedData(mail)))).toBe("0xbe609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2");
  });

  /** Random types, and a message that fits them. Structs refer to later structs only, so there is no cycle. */
  function randomTypedData(r: Random): TypedData {
    const names = ["Alpha", "Beta", "Gamma", "Delta"].slice(0, 1 + r.int(4));
    const atomic = () => r.pick(["string", "bytes", "bool", "address", "uint256", "uint8", "int256", "int24", "bytes32", "bytes4", "uint160"]);
    const types: TypedData["types"] = {};
    names.forEach((n, i) => {
      types[n] = Array.from({ length: 1 + r.int(4) }, (_, k) => {
        const base = i + 1 < names.length && r.int(2) ? r.pick(names.slice(i + 1)) : atomic();
        return { name: `f${k}`, type: base + r.pick(["", "", "", "[]", "[2]", "[][1]"]) };
      });
    });
    const value = (type: string): unknown => {
      const m = /^(.*)\[(\d*)\]$/.exec(type);
      if (m) return Array.from({ length: m[2] ? Number(m[2]) : r.int(3) }, () => value(m[1]!));
      if (types[type]) return Object.fromEntries(types[type]!.map((f) => [f.name, value(f.type)]));
      if (type === "string") return r.text();
      if (type === "bytes") return r.hex(r.int(70));
      if (type === "bool") return r.int(2) === 1;
      if (type === "address") return checksumAddress(r.hex(20));
      if (type.startsWith("bytes")) return r.hex(Number(type.slice(5)));
      if (type.startsWith("uint")) return r.big(Number(type.slice(4))).toString();
      const n = r.big(Number(type.slice(3)) - 1);
      return (r.int(2) ? -n : n).toString();
    };
    const all = { name: "App", version: "2", chainId: "1440000", verifyingContract: checksumAddress(r.hex(20)), salt: r.hex(32) };
    const domain = Object.fromEntries(Object.entries(all).filter(() => r.int(2)));
    return { types, primaryType: names[0]!, domain, message: value(names[0]!) as Record<string, unknown> };
  }

  it("hashes like viem and ethers on random types: nested structs, arrays of arrays, every domain", () => {
    for (let seed = 0; seed < 300; seed++) {
      const td = randomTypedData(random(seed));
      const ours = toHex(hashTypedData(parseTypedData(JSON.parse(JSON.stringify(td)))));
      // ethers wants only the types that are used
      const used = new Set<string>();
      const visit = (t: string) => {
        const b = t.replace(/(\[\d*\])+$/, "");
        if (!td.types[b] || used.has(b)) return;
        used.add(b);
        td.types[b]!.forEach((f) => visit(f.type));
      };
      visit(td.primaryType);
      const types = Object.fromEntries(Object.entries(td.types).filter(([k]) => used.has(k)));
      expect(ours, `ethers, seed ${seed}`).toBe(TypedDataEncoder.hash(td.domain, types, td.message));
      expect(ours, `viem, seed ${seed}`).toBe(viemHashTypedData(td as never));
    }
  });

  it("shows the visitor exactly the values that are signed, and only those", () => {
    const td = parseTypedData({ ...mail, message: { ...mail.message, note: "not in the type, so not signed", from: { ...(mail.message.from as object), hidden: "nor this" } } });
    const seen: [string, unknown][] = [];
    const hash = hashTypedData(td, (path, _t, v) => seen.push([path, v]));
    expect(seen).toEqual([["from.name", "Cow"], ["from.wallet", "0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826"], ["to.name", "Bob"], ["to.wallet", "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB"], ["contents", "Hello, Bob!"]]);
    expect(toHex(hash)).toBe("0xbe609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2");
  });

  it("refuses values that do not fit their type, instead of signing something near them", () => {
    const one = (type: string, v: unknown) => () => hashTypedData(parseTypedData({ domain: {}, types: { T: [{ name: "x", type }] }, primaryType: "T", message: { x: v } }));
    const bad: [string, unknown][] = [
      ["uint8", 256], ["uint8", -1], ["uint8", "1.5"], ["uint8", 1.5], ["uint8", "abc"], ["uint8", ""], ["uint8", null], ["uint8", true], ["uint256", 2 ** 60], ["uint256", "1e18"],
      ["int8", 128], ["int8", -129], ["bool", "true"], ["bool", 1], ["string", 5], ["bytes", "hello"], ["bytes", "0x0"], ["bytes4", "0x1234"], ["bytes4", "0x1234567890"],
      ["address", "0x1234"], ["address", "0x5AAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"], ["uint8[]", 5], ["uint8[2]", [1]], ["uint8[2]", [1, 2, 3]], ["uint8[]", [1, "x"]],
    ];
    for (const [type, v] of bad) expect(one(type, v), `${type} ${String(v)}`).toThrow(expect.objectContaining({ code: "bad_params" }));
    for (const [type, v] of [["uint8", 255], ["uint8", "0xff"], ["int8", -128], ["int8", "-1"], ["uint256", "115792089237316195423570985008687907853269984665640564039457584007913129639935"], ["uint8[0]", []], ["uint8[]", []]] as const) expect(one(type, v), `${type} ${String(v)}`).not.toThrow();
  });

  it("refuses types that are not types, and a domain that says more than it signs", () => {
    const td = (over: object) => () => hashTypedData(parseTypedData({ ...mail, ...over }));
    const bad: [string, object][] = [
      ["no such primary type", { primaryType: "Nope" }],
      ["signing the domain as a message", { primaryType: "EIP712Domain" }],
      ["an unknown field type", { types: { Mail: [{ name: "x", type: "Persom" }] } }],
      ["uint with no size", { types: { Mail: [{ name: "x", type: "uint" }] } }],
      ["uint7", { types: { Mail: [{ name: "x", type: "uint7" }] } }],
      ["uint264", { types: { Mail: [{ name: "x", type: "uint264" }] } }],
      ["uint08", { types: { Mail: [{ name: "x", type: "uint08" }] } }],
      ["bytes33", { types: { Mail: [{ name: "x", type: "bytes33" }] } }],
      ["a type named like an atomic one", { types: { ...mail.types, uint256: [{ name: "x", type: "string" }] } }],
      ["a type name that would change the hashed text", { types: { ...mail.types, "Evil(uint256 a)": [] } }],
      ["a field name that would change the hashed text", { types: { ...mail.types, Person: [{ name: "name,address x", type: "string" }] } }],
      ["a field twice", { types: { ...mail.types, Person: [...mail.types.Person!, { name: "name", type: "string" }] } }],
      ["a missing value", { message: { ...mail.message, contents: undefined } }],
      ["a domain field its own type leaves out", { types: { ...mail.types, EIP712Domain: [{ name: "name", type: "string" }] } }],
      ["a domain field with another type", { types: { ...mail.types, EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "string" }, { name: "verifyingContract", type: "address" }] } }],
      ["an unknown domain field", { domain: { ...mail.domain, extra: "1" } }],
      ["no types", { types: undefined }],
      ["a list for a message", { message: [] }],
    ];
    for (const [why, over] of bad) expect(td(over), why).toThrow(expect.objectContaining({ code: "bad_params" }));
    for (const junk of [null, 5, "x", []]) expect(() => parseTypedData(junk)).toThrow(expect.objectContaining({ code: "bad_params" }));
  });

  it("knows which chain the domain names, if any", () => {
    expect(typedDataChainId(parseTypedData(mail))).toBe(1n);
    expect(typedDataChainId(parseTypedData({ ...mail, domain: { name: "x" } }))).toBeNull();
  });

  it("a type that contains itself through a list works, as the standard allows", () => {
    const tree = { domain: {}, types: { Node: [{ name: "v", type: "uint8" }, { name: "kids", type: "Node[]" }] }, primaryType: "Node", message: { v: 1, kids: [{ v: 2, kids: [] }, { v: 3, kids: [{ v: 4, kids: [] }] }] } };
    expect(toHex(hashTypedData(parseTypedData(tree)))).toBe(viemHashTypedData(tree as never));
  });
});

it("the test key is the published one", () => {
  expect(ethersRecover(new Uint8Array(32), new SigningKey(KEY).sign(new Uint8Array(32)))).toBe(keyAddress(KEY));
});

describe("typed data that apps in wide use send", () => {
  const same = (td: any) => expect(toHex(hashTypedData(td))).toBe(viemHashTypedData(td));

  it("a colon in a type's name", () => {
    same({ domain: { name: "Exchange", chainId: 42161 }, types: { "Transaction:Send": [{ name: "amount", type: "string" }] }, primaryType: "Transaction:Send", message: { amount: "1.5" } });
    expect(() => hashTypedData({ domain: {}, types: { "A(b": [] }, primaryType: "A(b", message: {} })).toThrow(/not a type name/);
  });

  it("a transaction of the XRPL EVM's own kind, whose domain has its contract and salt as text", () => {
    const td = {
      types: {
        EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "string" }, { name: "salt", type: "string" }],
        Tx: [{ name: "chain_id", type: "string" }, { name: "fee", type: "Fee" }],
        Fee: [{ name: "gas", type: "string" }],
      },
      primaryType: "Tx",
      domain: { name: "Cosmos Web3", version: "1.0.0", chainId: 1449000, verifyingContract: "cosmos", salt: "0" },
      message: { chain_id: "xrplevm_1449000-1", fee: { gas: "200000" } },
    };
    same(td);
    const wrong = structuredClone(td);
    wrong.types.EIP712Domain[0]!.type = "bytes32";
    expect(() => hashTypedData(wrong)).toThrow(/the domain has no field/);
  });

  it("as a site writes it: JSON text, bigints, and fields left undefined", () => {
    const td = { domain: { name: "Shop", version: undefined, chainId: 1n }, types: { T: [{ name: "n", type: "uint256" }] }, primaryType: "T", message: { n: 5n } };
    const plain = { ...td, domain: { name: "Shop", chainId: 1 }, message: { n: "5" } };
    expect(toHex(hashTypedData(td))).toBe(toHex(hashTypedData(plain)));
    expect(toHex(hashTypedData(JSON.stringify(plain)))).toBe(toHex(hashTypedData(plain)));
    expect(() => hashTypedData("{")).toThrow(/not JSON/);
  });

  it("a number is shown as one, however it was written", () => {
    const seen: unknown[] = [];
    hashTypedData({ domain: {}, types: { T: [{ name: "a", type: "uint256" }, { name: "b", type: "int8" }, { name: "c", type: "bytes1" }] }, primaryType: "T", message: { a: "0xff", b: -5, c: "0x05" } }, (path, _type, value) => seen.push([path, value]));
    expect(seen).toEqual([["a", "255"], ["b", "-5"], ["c", "0x05"]]);
  });
});
