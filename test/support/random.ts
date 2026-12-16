// Random inputs that are the same on every run: a failure names its seed, and running again reproduces it.

export interface Random {
  int(maxExclusive: number): number;
  bytes(n: number): Uint8Array;
  hex(n: number): `0x${string}`;
  /** A bigint of up to `bits` bits, small values and the extremes included more often than chance would. */
  big(bits: number): bigint;
  pick<T>(xs: readonly T[]): T;
  text(): string;
}

export function random(seed: number): Random {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const r: Random = {
    int: (max) => Math.floor(next() * max),
    bytes: (n) => Uint8Array.from({ length: n }, () => r.int(256)),
    hex: (n) => `0x${Buffer.from(r.bytes(n)).toString("hex")}`,
    big(bits) {
      const max = (1n << BigInt(bits)) - 1n;
      const edge = [0n, 1n, 127n, 128n, 255n, 256n, max, max - 1n];
      return (r.int(3) === 0 ? r.pick(edge) : BigInt(r.hex(Math.ceil(bits / 8))) >> BigInt(r.int(bits))) & max;
    },
    pick: (xs) => xs[r.int(xs.length)]!,
    text: () => Array.from({ length: r.int(40) }, () => r.pick(["a", "Z", " ", "é", "世", "😀", "\n", "0", "{", "\\"])).join(""),
  };
  return r;
}
