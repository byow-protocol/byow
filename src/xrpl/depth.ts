// How deep a serialized transaction nests, without decoding it. Zero dependencies.
//
// xrpl.js reads an object inside an object again at every level, so a couple of kilobytes of nothing but "here begins an object" keep a
// server busy for seconds. The ledger itself allows ten levels. This walks over the fields once, reading only their lengths.

const FIXED: Readonly<Record<number, number>> = { 1: 2, 2: 4, 3: 8, 4: 16, 5: 32, 9: 12, 10: 4, 11: 8, 16: 1, 17: 20, 20: 12, 21: 24, 22: 48, 23: 64, 26: 20 };
const PREFIXED = new Set([7, 8, 19]); // a blob, an account, a list of hashes: the length comes first
const OBJECT = 14;
const ARRAY = 15;
const MAX_DEPTH = 10;

/** Can a decoder be let loose on this? False for anything that nests deeper than the ledger allows, or that cannot be walked over at all. */
export function isShallow(b: Uint8Array): boolean {
  let at = 0;
  let depth = 0;
  const byte = (): number => {
    if (at >= b.length) throw new RangeError();
    return b[at++]!;
  };
  const skip = (n: number): void => {
    at += n;
    if (at > b.length) throw new RangeError();
  };
  const prefixed = (): void => {
    const first = byte();
    if (first === 255) throw new RangeError();
    skip(first <= 192 ? first : first <= 240 ? 193 + (first - 193) * 256 + byte() : 12481 + (first - 241) * 65536 + byte() * 256 + byte());
  };
  const zeros = (from: number, n: number): boolean => b.subarray(from, from + n).every((x) => x === 0);
  /** XRP is twenty zeros. A token has its issuer after the currency, and one kind of token has "account one" and four bytes more there. */
  const issue = (): void => {
    skip(20);
    if (zeros(at - 20, 20)) return;
    skip(20);
    if (zeros(at - 20, 19) && b[at - 1] === 1) skip(4);
  };
  try {
    while (at < b.length) {
      const head = byte();
      const type = head >> 4 || byte();
      const field = head & 15 || byte();
      if (type === OBJECT || type === ARRAY) {
        depth += field === 1 ? -1 : 1; // field 1 ends one
        if (depth < 0 || depth > MAX_DEPTH) return false;
      } else if (type in FIXED) skip(FIXED[type]!);
      else if (PREFIXED.has(type)) prefixed();
      else if (type === 6) skip(b[at]! & 0x80 ? 48 : b[at]! & 0x20 ? 33 : 8); // a token, a multi-purpose token, or drops
      else if (type === 24) issue();
      else if (type === 25) for (let i = 0; i < 2; i++) prefixed(), issue(); // a bridge: a door account and what it holds, twice
      else if (type === 18) {
        // Paths: steps of up to three parts, 0xff between paths and 0x00 at the end.
        for (let step = byte(); step !== 0; step = byte()) if (step !== 0xff) skip(20 * ((step & 0x01 ? 1 : 0) + (step & 0x10 ? 1 : 0) + (step & 0x20 ? 1 : 0)));
      } else return false;
    }
    return depth === 0;
  } catch {
    return false; // it ends in the middle of something
  }
}
