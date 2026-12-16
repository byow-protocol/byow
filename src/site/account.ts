// The server's half of "any wallet, any chain": one check for an account a page says its user connected.
// Zero dependencies of its own. Each chain's check comes from the profile you hand it.

import { ByowError, chainFamily, isPlainObject, type Profile } from "../protocol.js";
import type { Account } from "./wallet.js";

export interface AccountExpectation {
  /** Checking profiles, one per chain family you accept, each told the origin you serve: `xrplVerified({ origin })`, `evmVerified({ origin, rpc })`. */
  profiles: readonly Profile[];
  /** The chains you accept. The page says which one it used; it does not get to choose one you never offered. */
  chains: readonly string[];
  /** The nonce YOU issued to this visitor. Single use: delete it before you call this. */
  challenge: string;
}

export type AccountCheck =
  | { ok: true; chain: string; address: string; /** Everything the proof established, as the family's profile returns it. */ account: Account }
  | { ok: false; reason: string };

/**
 * Does the visitor control this account? `account` is what `wallet.connect()` resolved to, as the page posted it: untrusted.
 * An `ok` is a proven address on one of your chains, whichever wallet it came from. Throws only for a mistake in your
 * own configuration.
 */
export async function verifyAccount(account: unknown, want: AccountExpectation): Promise<AccountCheck> {
  // Without a nonce there is no proof, only a claim. A missing one is a bug in the caller, and must not read as "fine".
  if (typeof want.challenge !== "string" || want.challenge === "") throw new TypeError("verifyAccount needs the challenge you issued");
  const no = (reason: string): AccountCheck => ({ ok: false, reason });
  if (!isPlainObject(account)) return no("not an account");
  const chain = account.chain;
  if (typeof chain !== "string" || !want.chains.includes(chain)) return no("not a chain this site accepts");
  const profile = want.profiles.find((p) => p.family === chainFamily(chain));
  if (!profile?.connect) throw new TypeError(`verifyAccount has no profile for ${chain}`);
  // The plain profiles only check an answer's shape. Accepting one here would turn every claim into a login.
  if (profile.verifies !== true) throw new TypeError(`the profile for ${profile.family} does not verify proofs: use its checking profile (for example xrplVerified)`);
  const params = { chain, challenge: want.challenge };
  try {
    profile.validateParams(profile.connect, params);
    const parsed = (await profile.parseResult(profile.connect, account, params)) as Omit<Account, "chain">;
    return { ok: true, chain, address: parsed.address, account: { chain, ...parsed } };
  } catch (e) {
    if (e instanceof ByowError) return no(e.message);
    throw e;
  }
}
