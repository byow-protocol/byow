// Reference signer for Stellar, and the network adapter (horizon). seedSigner keeps a secret key in memory and is for demos and tests: a real
// wallet decides its own key story and implements StellarSigner itself.

import { ed25519 } from "@noble/curves/ed25519.js";
import { VERSION, decodeKey, encodeKey } from "./strkey.js";
import type { StellarSigner } from "./wallet.js";

export { horizon, type Horizon } from "./horizon.js";

/** The secret key text (S...) of 32 random bytes. */
export const encodeSeed = (bytes: Uint8Array): string => encodeKey(VERSION.seed, bytes);

export function seedSigner(seed: string, chains: string[] = ["stellar:testnet"]): StellarSigner {
  const secret = decodeKey(VERSION.seed, seed);
  if (!secret) throw new TypeError("not a Stellar secret key (S...)");
  const address = encodeKey(VERSION.account, ed25519.getPublicKey(secret));
  return { chains, getAccount: async () => ({ address }), sign: async (hash) => ed25519.sign(hash, secret) };
}
