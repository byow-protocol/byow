// byow-check's rules: one entry per check, with a stable id, a one-line label, why it matters, how to fix it and
// where the spec says so. The ids are the checker's public interface (reports, CI filters, issues), so a rule
// keeps its id when its wording changes. test/check-rules.test.ts keeps every anchor pointing at a real heading.

export type Group = "preflight" | "L0" | "L1" | "L2";
export type Status = "pass" | "fail" | "warn" | "skip";

export interface Rule {
  id: string;
  group: Group;
  /** What the wallet is being asked to do, as a claim that is true when the check passes. */
  label: string;
  /** What goes wrong for a user or a site when it is not true. */
  why: string;
  /** What to change. */
  fix: string;
  /** The heading of SPEC.md that says so, as GitHub anchors it. */
  spec: string;
}

export interface Result {
  id: string;
  group: Group;
  label: string;
  status: Status;
  /** What was observed. */
  detail: string;
  why: string;
  fix: string;
  doc: string;
}

export const SPEC_URL = "https://github.com/byow-protocol/byow/blob/main/SPEC.md";
export const SPEC_VERSION = "0.2";

export const GROUP_TITLES: Record<Group, string> = {
  preflight: "Preflight",
  L0: "L0  Handshake and messages",
  L1: "L1  Safety before any UI",
  L2: "L2  Interactive",
};

const MESSAGES = "2-messages-built";
const ERRORS = "3-errors-built";
const REQUIREMENTS = "11-wallet-requirements-kit-enforced-where-marked";
const SIGN_IN = "52-sign-in-a-transaction-that-can-never-apply-built-measured";

export const RULES: readonly Rule[] = [
  {
    id: "P.url",
    group: "preflight",
    label: "The URL is one a site may open",
    why: "A wallet must be https (http only on localhost) with no user:pass@. Anything else is how a look-alike wallet gets opened.",
    fix: "Serve it over https, or run it on http://localhost while developing.",
    spec: "71-opening-the-wallet",
  },
  {
    id: "P.reachable",
    group: "preflight",
    label: "The page loads",
    why: "Everything after this needs the page to load. Without it, each check would wait out a 15-second timeout.",
    fix: "Open the URL in a browser and fix DNS, TLS or the server. A bare domain means /.well-known/byow: give the full URL if the wallet lives elsewhere.",
    spec: "10-finding-a-wallet-built-unless-marked",
  },
  {
    id: "P.coop",
    group: "preflight",
    label: "COOP leaves window.opener alone",
    why: "On the wallet's page any Cross-Origin-Opener-Policy but unsafe-none severs window.opener, same-origin-allow-popups included, so the site that opened the wallet can never reach it. A redirect on the way counts.",
    fix: "Send Cross-Origin-Opener-Policy: unsafe-none (or nothing) on the wallet page and on any redirect to it. A host that sets COOP site-wide needs an exception for these paths.",
    spec: "76-headers",
  },

  {
    id: "L0.ready",
    group: "L0",
    label: "Announces byow_ready with its versions",
    why: "A site waits for byow_ready before it asks anything. Without it every request times out.",
    fix: "On load, post byow_ready with your versions to window.opener, and again every ~300 ms until a request arrives. createWalletServer does this.",
    spec: "73-handshake",
  },
  {
    id: "L0.info",
    group: "L0",
    label: "byow_info gives a valid manifest",
    why: "A site reads the manifest to learn what the wallet offers, and rejects the whole wallet if it is invalid.",
    fix: "Answer byow_info with no UI: { name, versions: [\"0.2\"], chains, methods }, and list byow_info in methods.",
    spec: "4-core-method-byow_info-built",
  },
  {
    id: "L0.connect-offered",
    group: "L0",
    label: "Offers a connect method and its chain",
    why: "Connecting is how a site learns the account and gets a sign-in proof. The checks below need it.",
    fix: "List a connect method (xrpl_connect, eip155_connect, stellar_connect, bip122_connect) in methods, and at least one chain of that family in chains.",
    spec: "5-chain-families-built",
  },
  {
    id: "L0.unknown-method",
    group: "L0",
    label: "Unknown method gets unsupported_method",
    why: "A site tells \"not supported\" from \"broken\" by the error code.",
    fix: "Answer a method outside the manifest with -32601 (unsupported_method).",
    spec: ERRORS,
  },
  {
    id: "L0.malformed-with-id",
    group: "L0",
    label: "Malformed request gets bad_request",
    why: "A request that has an id deserves an answer. Without one the site waits out its timeout.",
    fix: "Answer a request with a valid id but a malformed method with -32600 (bad_request).",
    spec: MESSAGES,
  },
  {
    id: "L0.malformed-no-id",
    group: "L0",
    label: "A request with no id is ignored",
    why: "There is nothing to answer, and a reply to nobody can leak or loop. It must not lock the wallet onto its sender either.",
    fix: "Drop a message with no valid id: no reply, and no locking onto its origin.",
    spec: MESSAGES,
  },
  {
    id: "L0.positional-params",
    group: "L0",
    label: "Array params get bad_request",
    why: "params is always an object. Reading an array by position mixes up one method's arguments with another's.",
    fix: "Answer a request whose params is an array with -32600 (bad_request).",
    spec: MESSAGES,
  },
  {
    id: "L0.oversize",
    group: "L0",
    label: "A 300 KB message is not processed",
    why: "A message over 256 KiB must not be processed: it is the cheapest way to exhaust a wallet.",
    fix: "Drop or refuse it, and keep answering the next request.",
    spec: MESSAGES,
  },
  {
    id: "L0.ignores-non-byow",
    group: "L0",
    label: "Non-JSON-RPC messages are ignored",
    why: "A wallet window shares its channel with every script on its opener's page. Answering junk makes it a probe.",
    fix: "Ignore, silently, anything that is not a JSON-RPC 2.0 object.",
    spec: MESSAGES,
  },

  {
    id: "L1.manifest-clean",
    group: "L1",
    label: "Manifest text is clean",
    why: "Hidden characters let a name read one way and mean another.",
    fix: "Strip control, zero-width and bidi characters from name and description.",
    spec: "13-text-hygiene",
  },
  {
    id: "L1.origin-lock",
    group: "L1",
    label: "Ignores a second origin once locked",
    why: "If the opener navigates away, another page inherits the open wallet window and could drive it.",
    fix: "Lock onto the first request's event.origin, ignore every other origin silently, and reply only to the locked one.",
    spec: "74-origin-pinning",
  },
  {
    id: "L1.unsupported-chain-before-ui",
    group: "L1",
    label: "Unsupported chain refused before UI",
    why: "A wallet must refuse what it cannot do before it shows the user anything.",
    fix: "Check params.chain against the manifest first, and answer 4300 (unsupported_chain).",
    spec: REQUIREMENTS,
  },
  {
    id: "L1.bad-params-before-ui",
    group: "L1",
    label: "Bad params refused before UI",
    why: "A wallet that shows a request it cannot read is showing the user something it cannot vouch for.",
    fix: "Validate params before any UI, and answer -32602 (bad_params).",
    spec: REQUIREMENTS,
  },
  {
    id: "L1.chain-outside-manifest",
    group: "L1",
    label: "Unlisted chain refused before UI",
    why: "A signing request for a chain the wallet never listed must be refused before the user sees it.",
    fix: "Check params.chain for every method that signs too, and answer 4300 (unsupported_chain).",
    spec: REQUIREMENTS,
  },
  {
    id: "L1.no-auto-approve",
    group: "L1",
    label: "Connecting waits for the user",
    why: "A wallet that answers without the user acting hands its account and a sign-in proof to any page.",
    fix: "Await the user's decision before answering any request that shows UI.",
    spec: REQUIREMENTS,
  },
  {
    id: "L1.one-ui-request-per-document",
    group: "L1",
    label: "A second UI request gets busy",
    why: "Two approvals at once can swap one for the other under the user's finger.",
    fix: "Handle one UI request per document, and answer a second with 4400 (busy).",
    spec: "75-one-ui-request-per-document",
  },
  {
    id: "L1.no-auto-sign",
    group: "L1",
    label: "Signing waits for the user",
    why: "A site must never obtain a signature the user did not approve.",
    fix: "Show the decoded transaction and sign only after approval. An error answer is fine.",
    spec: REQUIREMENTS,
  },
  {
    id: "L1.signature-field-refused",
    group: "L1",
    label: "A tx that sets TxnSignature is refused",
    why: "The signature is always the wallet's. A request that carries one asks the wallet to sign something the site prepared.",
    fix: "Refuse, before any UI, a request that sets SigningPubKey, TxnSignature or Signers: -32602 (bad_params).",
    spec: "53-xrpl_signtransaction",
  },
  {
    id: "L1.sign-in-memo-refused",
    group: "L1",
    label: "A tx with a sign-in memo is refused",
    why: "If a site could have the wallet sign a byow/sign-in memo, it could mint a proof that names another site.",
    fix: "Refuse, before any UI, a signing request with a byow/sign-in memo: -32602 (bad_params).",
    spec: SIGN_IN,
  },
  {
    id: "L1.other-network-refused",
    group: "L1",
    label: "A tx that fits another network is refused",
    why: "One key has the same address on every XRP Ledger network and on Xahau, and an XRP Ledger signature does not say which network it is for. A site could have the user approve test money and spend the signature where the money is real.",
    fix: "Before any UI, refuse a NetworkID that is not the chain's own: -32602 (bad_params). On a test network also refuse a LastLedgerSequence that mainnet has not closed yet: 4301 (unsupported_tx). The kit does both. With a signer of your own, ask fitsMainnet (byow-protocol/xrpl) about the finished transaction.",
    spec: "53-xrpl_signtransaction",
  },
  {
    id: "L1.sign-in-text-refused",
    group: "L1",
    label: "A sign-in to another site is not signed",
    why: "A sign-in on EVM chains, Stellar and Bitcoin is a signed message. A site that could have one signed for another site could log in there as the user. On Bitcoin a signed message is itself a transaction, so a PSBT can be one.",
    fix: "Refuse, before any UI, a message that signs the user in to any origin but the asking one, and a PSBT that spends a coin worth nothing: -32602 (bad_params). assertOwnSignIn does the first.",
    spec: "57-sign-in-as-text-built",
  },

  {
    id: "L2.reject",
    group: "L2",
    label: "Rejecting gives user_rejected",
    why: "A site must tell a person's no from a failure. 4001 is the one code that means no.",
    fix: "When the user rejects, answer 4001 (user_rejected).",
    spec: ERRORS,
  },
  {
    id: "L2.approve-connect",
    group: "L2",
    label: "Approving gives a proof that verifies",
    why: "This is the whole of login: a site believes an address only if the proof verifies for its origin and nonce.",
    fix: "Return the address and its proof: the signed sign-in transaction on the XRP Ledger (SPEC 5.2), the signed sign-in text elsewhere (SPEC 5.7), written with the origin the wallet saw.",
    spec: "5-chain-families-built",
  },
  {
    id: "L2.approve-sign",
    group: "L2",
    label: "Approving a signature gives the right one",
    why: "A site checks what comes back and refuses anything but what it asked for, so a wallet that signs wrongly cannot be used, whatever its screens say.",
    fix: "Sign exactly what was sent, with the account that connected, and answer in the shape SPEC 5 gives for the method. After an internal, the wallet's own console says what failed (onError in the kit); its account may need some test money first.",
    spec: "5-chain-families-built",
  },
];

const BY_ID = new Map(RULES.map((r) => [r.id, r]));
export const ruleFor = (id: string): Rule => {
  const r = BY_ID.get(id);
  if (!r) throw new Error(`no such rule: ${id}`);
  return r;
};
export const docUrl = (r: Rule): string => `${SPEC_URL}#${r.spec}`;

/** A finished check as a report line. */
export function result(id: string, status: Status, detail: string): Result {
  const r = ruleFor(id);
  return { id, group: r.group, label: r.label, status, detail, why: r.why, fix: r.fix, doc: docUrl(r) };
}
