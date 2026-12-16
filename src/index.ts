// BYOW site SDK. One wallet handle (ByowWallet) over three ways of reaching a wallet:
// a popup (window), the wallets already in this browser (page), a link (link). And, for a site's server, one check
// for the account it hands back (verifyAccount). Nothing here knows a chain: those are profiles.

export * from "./protocol.js";
export { newChallenge } from "./signin.js";
export { ByowWallet, type Account, type ByowOptions, type CallSpec, type Carrier, type CarrierKind, type ConnectOptions, type RequestToSend, type WalletInfo } from "./site/wallet.js";
export { verifyAccount, type AccountCheck, type AccountExpectation } from "./site/account.js";
export { prepareByow, windowCarrier, type Isolation, type WindowOptions } from "./site/window.js";
export { discoverWallets, type AnnouncedWallet, type PageOptions } from "./site/page.js";
export { completeReturn, mailboxCarrier, returnCarrier, type MailboxCarrierOptions, type ReturnCarrierOptions } from "./site/link.js";
export { FRONT_DOOR_PATH, parseWalletUrl, rememberedWallets, resolveWallet, walletFromLocation, type RememberedWallet } from "./site/discovery.js";
export { LINK_PREFIX, formatRequestLink, hasLink, parseLink, type AnswerLink, type ParsedLink, type RequestLink } from "./link.js";
