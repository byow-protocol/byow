// A PSBT as the lists of records it is (BIP-174, BIP-370), for one question: is this the same PSBT, with signatures added and nothing
// else? Comparing every record byte for byte needs no understanding of any of them, so it cannot misunderstand one.

import { toHex, fromHex } from "./address.js";

/** Key -> value, both hex. */
export type PsbtMap = Map<string, string>;

const MAGIC = "70736274ff"; // "psbt", 0xff

/** The global records, then those of each input, then those of each output. null when the bytes are not a PSBT. */
export function psbtMaps(b: Uint8Array): PsbtMap[] | null {
  if (toHex(b.subarray(0, 5)) !== MAGIC) return null;
  let at = 5;
  const size = (): number => {
    const first = b[at++] ?? NaN;
    const more = first < 253 ? 0 : first === 253 ? 2 : first === 254 ? 4 : NaN; // nothing here needs eight bytes of length
    let n = more ? 0 : first;
    for (let i = 0; i < more; i++) n += (b[at++] ?? NaN) * 256 ** i;
    return Number.isNaN(more) ? NaN : n;
  };
  const bytes = (n: number): string | null => (at + n <= b.length ? toHex(b.subarray(at, (at += n))) : null);
  const maps: PsbtMap[] = [];
  while (at < b.length) {
    const map: PsbtMap = new Map();
    for (;;) {
      const keySize = size();
      if (keySize === 0) break;
      const key = keySize > 0 ? bytes(keySize) : null;
      const value = key === null ? null : bytes(size());
      if (key === null || value === null || map.has(key)) return null;
      map.set(key, value);
    }
    maps.push(map);
  }
  return maps;
}

export function psbtBytes(maps: readonly PsbtMap[]): Uint8Array {
  const size = (n: number): string => toHex(n < 253 ? Uint8Array.of(n) : n <= 0xffff ? Uint8Array.of(253, n, n >>> 8) : Uint8Array.of(254, n, n >>> 8, n >>> 16, n >>> 24));
  return fromHex(MAGIC + maps.map((m) => [...m].map(([k, v]) => size(k.length / 2) + k + size(v.length / 2) + v).join("") + "00").join(""))!;
}

const kind = (key: string): string => key.slice(0, 2);
/** A partial signature, the two halves of a finished input, and the two kinds of taproot signature. */
const SIGNATURES = new Set(["02", "07", "08", "13", "14"]);
/** The coin an input spends. A finished input keeps this and may drop the rest (BIP-174). */
const COIN = new Set(["00", "01"]);
/** Whether inputs and outputs may still be added (BIP-370). Signing settles it. */
export const MODIFIABLE = "06";

/** The inputs that have a signature in `after` that they did not have in `before`. */
export function newlySigned(before: readonly PsbtMap[], after: readonly PsbtMap[], inputs: number): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < inputs; i++) for (const k of after[i + 1]?.keys() ?? []) if (SIGNATURES.has(kind(k)) && !before[i + 1]?.has(k)) out.add(i);
  return out;
}

/**
 * What was done to a PSBT besides signing the inputs in `mine`, or null for nothing. Everything it said about the transaction, the
 * outputs and other people's inputs has to be there still: the next person to sign goes by it.
 */
export function tampered(before: readonly PsbtMap[], after: readonly PsbtMap[], inputs: number, mine: ReadonlySet<number>): string | null {
  if (before.length !== after.length) return "the wallet answered with another PSBT";
  for (const [i, was] of before.entries()) {
    const is = after[i]!;
    const input = i >= 1 && i <= inputs ? i - 1 : null;
    const own = input !== null && mine.has(input);
    const finished = own && (is.has("07") || is.has("08"));
    const what = input === null ? "the wallet changed the PSBT" : `the wallet changed what the PSBT says about input ${input}`;
    for (const [k, v] of was) if (is.get(k) !== v && !(i === 0 && k === MODIFIABLE) && !(finished && !COIN.has(kind(k)))) return what;
    for (const k of is.keys()) if (!was.has(k) && !(input !== null && (own || SIGNATURES.has(kind(k)))) && !(i === 0 && k === MODIFIABLE)) return what;
  }
  return null;
}
