// Stellar addresses and keys as text (SEP-23): base32 of a version byte, the key and a checksum. Zero dependencies.

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** The version byte is what the first letter shows. */
export const VERSION = {
  account: 6 << 3, // G...
  muxed: 12 << 3, // M...: an account, and a number that tells its users apart
  seed: 18 << 3, // S...: a secret key
  contract: 2 << 3, // C...
} as const;
const LENGTH: Record<number, number> = { [VERSION.account]: 32, [VERSION.muxed]: 40, [VERSION.seed]: 32, [VERSION.contract]: 32 };

function base32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let acc = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(acc >> bits) & 31];
      acc &= (1 << bits) - 1;
    }
  }
  return bits ? out + ALPHABET[(acc << (5 - bits)) & 31] : out;
}

/** CRC-16 (XModem), low byte first. */
function checksum(bytes: Uint8Array): [number, number] {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return [crc & 0xff, crc >> 8];
}

export function encodeKey(version: number, key: Uint8Array): string {
  const body = Uint8Array.of(version, ...key);
  return base32(Uint8Array.of(...body, ...checksum(body)));
}

/** The bytes behind a key of this kind, or null. Writing them again must give the same text, which is what SEP-23 asks for. */
export function decodeKey(version: number, text: unknown): Uint8Array | null {
  if (typeof text !== "string" || !/^[A-Z2-7]{56,69}$/.test(text)) return null;
  const bytes = new Uint8Array(Math.floor((text.length * 5) / 8));
  let bits = 0;
  let acc = 0;
  let at = 0;
  for (const c of text) {
    acc = (acc << 5) | ALPHABET.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[at++] = acc >> bits;
      acc &= (1 << bits) - 1;
    }
  }
  const key = bytes.subarray(1, -2);
  return bytes[0] === version && key.length === LENGTH[version] && encodeKey(version, key) === text ? key.slice() : null;
}

/** The account address (G...) of a 32-byte ed25519 public key. */
export const accountAddress = (publicKey: Uint8Array): string => encodeKey(VERSION.account, publicKey);
/** The public key an account address is, or null when it is not one. */
export const accountKey = (address: unknown): Uint8Array | null => decodeKey(VERSION.account, address);
export const isAccount = (v: unknown): v is string => accountKey(v) !== null;
/** The account behind an address: a muxed one (M...) is an account and a number, and the number means nothing to the network. */
export function plainAccount(address: string): string {
  const muxed = decodeKey(VERSION.muxed, address);
  return muxed ? encodeKey(VERSION.account, muxed.subarray(0, 32)) : address;
}
/** Where a payment can go: an account, or an account with a number (a muxed address). */
export const isDestination = (v: unknown): v is string => isAccount(v) || decodeKey(VERSION.muxed, v) !== null;
