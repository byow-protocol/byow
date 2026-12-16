// The one screen a wallet author writes, for every chain: who is asking, what they ask, approve or reject.
// Each family's handlers turn a request into rows; the screen only has to show them. Zero dependencies.

import { hasUnsafeText } from "../protocol.js";
import type { OriginProof } from "./core.js";

/** One line of a review. `warn` is for the user's attention: show it next to the value, and make it stand out. */
export interface Row {
  label: string;
  value: string;
  warn?: string;
}

/** Who is asking, as the review screen must show it. Display `origin` verbatim and large; when null, say the site is unknown. */
export interface Asking {
  origin: string | null;
  /** "delivery" means the origin is only where the answer is sent (a link), not a page the browser vouched for. Say so. */
  originProof: OriginProof;
}

export interface ConnectView extends Asking {
  chain: string;
  /** The chain's name, for people: "XRPL EVM Testnet". Show it: real money and test money look alike without it. */
  network: string;
  address: string;
  /** Present when the site also wants proof that this wallet controls the address. */
  challenge?: string;
}

export interface SignView extends Asking {
  what: "transaction" | "message" | "typed data";
  chain: string;
  /** The chain's name, for people. A transaction's rows say it too. */
  network: string;
  address: string;
  /**
   * The account the site wants signed for. If it differs from `address` the request will be refused (`wrong_account`) after
   * approval, so the screen SHOULD say so now rather than let the user approve something that fails.
   */
  askedAccount?: string;
  rows: Row[];
  /** The most it can cost, with the coin's name. Absent when nothing is paid. */
  fee?: string;
  /** Whether this wallet will hand the transaction to the network itself. Absent for a message. */
  submit?: boolean;
}

/** Implement this once and hand it to every family's handlers. */
export interface Review {
  /** Show who is asking and which address will be shared. Resolve true on approve. */
  connect(v: ConnectView): Promise<boolean>;
  /** Show every row. Resolve true on approve. */
  sign(v: SignView): Promise<boolean>;
}

/** A transaction's rows always say which network it is for, whoever wrote them. */
export const withNetwork = (rows: readonly Row[], network: string): Row[] => (rows.some((r) => r.label === "Network") ? [...rows] : [...rows, { label: "Network", value: network }]);

/**
 * For a transaction the wallet cannot make: too little money, say, or a node that does not answer. It goes above the other rows, and the
 * site hears of it only after the user has acted. An answer at once would let any page find out what this account can pay, one
 * silent question at a time.
 */
export const problemRow = (why: string): Row => ({ label: "Problem", value: why, warn: "Nothing will be signed." });

/**
 * A message as rows. Text is shown as it is; text with characters that cannot be seen, or that reorder what can, is shown
 * with them spelled out, because what the user reads has to be what they sign. Bytes that are not text are shown as hex.
 */
export function messageRows(bytes: Uint8Array): Row[] {
  let text: string | null = null;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    /* not text */
  }
  if (text === null) {
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return [{ label: "Data", value: "0x" + hex, warn: "This is not readable text. The wallet cannot tell you what signing it means." }];
  }
  if (text === "") return [{ label: "Message", value: "(empty)" }];
  // Line breaks and tabs are part of ordinary text. Everything else hasUnsafeText knows is spelled out.
  if (!hasUnsafeText(text.replace(/[\n\t]/g, ""))) return [{ label: "Message", value: text }];
  const spelled = Array.from(text, (c) => (c === "\n" || c === "\t" || !hasUnsafeText(c) ? c : `\\u{${c.codePointAt(0)!.toString(16)}}`)).join("");
  return [{ label: "Message", value: spelled, warn: "This message has hidden characters. They are shown as \\u{...}." }];
}
