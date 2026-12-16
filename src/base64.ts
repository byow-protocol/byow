// Standard base64, strictly: one spelling per value. Stellar and Bitcoin both write transactions and signatures this way.
// Zero dependencies.

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** null for anything that is not exactly what toBase64 would have written: no spaces, no missing or extra padding. */
export function fromBase64(text: unknown, maxBytes = 192 * 1024): Uint8Array | null {
  if (typeof text !== "string" || text.length % 4 !== 0 || text.length > (maxBytes / 3) * 4 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  try {
    const out = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    return out.length <= maxBytes && toBase64(out) === text ? out : null;
  } catch {
    return null;
  }
}
