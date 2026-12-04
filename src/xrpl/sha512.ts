// SHA-512, and the "half" the XRP Ledger takes of it. It exists for one job: the ID of a signed transaction
// (SHA-512Half of "TXN\0" and the blob) when the transaction can only be decoded by a codec that is not xrpl.js's.
// xrpl.js's own hasher decodes first and so cannot hash a Xahau-only transaction. The blob is hashed as given,
// so nothing here depends on what the transaction means.
//
// Written with BigInt so that each line is the standard's: it is not fast, and a transaction is a few hundred
// bytes. The constants are computed at first use from the primes (the standard defines them as fractional
// parts of square and cube roots), which is shorter than 88 literals and cannot have a typo. The tests pin it
// against node:crypto at every length around the block size.

const MASK = (1n << 64n) - 1n;
const rotr = (x: bigint, n: bigint): bigint => ((x >> n) | (x << (64n - n))) & MASK;

/** floor(n^(1/k)) */
function iroot(n: bigint, k: bigint): bigint {
  let lo = 0n;
  let hi = 1n << (BigInt(n.toString(2).length) / k + 1n);
  while (lo < hi) {
    const mid = (lo + hi + 1n) >> 1n;
    if (mid ** k <= n) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

let constants: { h0: bigint[]; k: bigint[] } | undefined;
function init(): { h0: bigint[]; k: bigint[] } {
  if (constants) return constants;
  const primes: bigint[] = [];
  for (let n = 2n; primes.length < 80; n++) if (primes.every((p) => n % p !== 0n)) primes.push(n);
  return (constants = {
    h0: primes.slice(0, 8).map((p) => iroot(p << 128n, 2n) & MASK), // sqrt(p) * 2^64, fractional part
    k: primes.map((p) => iroot(p << 192n, 3n) & MASK), //              cbrt(p) * 2^64, fractional part
  });
}

export function sha512(data: Uint8Array): Uint8Array {
  const { h0, k } = init();
  const len = data.length;
  const total = ((len + 17 + 127) >> 7) << 7; // the 0x80 byte and the 16-byte bit length must fit
  const buf = new Uint8Array(total);
  buf.set(data);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setBigUint64(total - 8, BigInt(len) * 8n); // the upper half of the 128-bit length is zero
  const h = [...h0];
  const w = new Array<bigint>(80).fill(0n);
  for (let off = 0; off < total; off += 128) {
    for (let t = 0; t < 16; t++) w[t] = view.getBigUint64(off + t * 8);
    for (let t = 16; t < 80; t++) {
      const a = w[t - 15]!;
      const b = w[t - 2]!;
      w[t] = (w[t - 16]! + (rotr(a, 1n) ^ rotr(a, 8n) ^ (a >> 7n)) + w[t - 7]! + (rotr(b, 19n) ^ rotr(b, 61n) ^ (b >> 6n))) & MASK;
    }
    let [a, b, c, d, e, f, g, hh] = h as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];
    for (let t = 0; t < 80; t++) {
      const t1 = (hh + (rotr(e, 14n) ^ rotr(e, 18n) ^ rotr(e, 41n)) + ((e & f) ^ (~e & MASK & g)) + k[t]! + w[t]!) & MASK;
      const t2 = ((rotr(a, 28n) ^ rotr(a, 34n) ^ rotr(a, 39n)) + ((a & b) ^ (a & c) ^ (b & c))) & MASK;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) & MASK;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) & MASK;
    }
    [a, b, c, d, e, f, g, hh].forEach((v, i) => (h[i] = (h[i]! + v) & MASK));
  }
  const out = new Uint8Array(64);
  const outView = new DataView(out.buffer);
  h.forEach((v, i) => outView.setBigUint64(i * 8, v));
  return out;
}

const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
const fromHex = (s: string): Uint8Array => Uint8Array.from((s.match(/../g) ?? []).map((h) => parseInt(h, 16)));

/** The XRP Ledger's hash: the first 32 bytes of SHA-512, as upper-case hex. Input is hex. */
export const sha512Half = (hex: string): string => toHex(sha512(fromHex(hex)).subarray(0, 32));

/** The ID of a signed transaction, from its blob alone: SHA-512Half of "TXN\0" followed by the blob. */
export const signedTxId = (blob: string): string => sha512Half("54584E00" + blob);
