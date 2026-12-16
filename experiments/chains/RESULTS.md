# The chain families, on real chains, measured 2026-12-16

Each script runs the reference kit, the site SDK and the verifiers in one process, against a chain that has never heard of
any of them. Test networks, read-only calls and throwaway keys only. All of it was run again after the code had been read a second
time and fixed, with the same results; the hashes below are from the first run.

```bash
KEY=0x<a throwaway key> node experiments/chains/run.mjs fund-xrpl-evm     # test XRP, from the XRP Ledger testnet's faucet over the bridge
KEY=0x<the same key> node experiments/chains/run.mjs evm                  # or: evm eip155:<id> <rpc>
node experiments/chains/run.mjs smart-accounts
node experiments/chains/run.mjs stellar
node experiments/chains/run.mjs xrpl
BITCOIND=<path to bitcoind> node experiments/chains/run.mjs bitcoin
```

## XRPL EVM testnet (`eip155:1449000`)

| What | Result |
|---|---|
| Sign in | verified |
| Pay 0.01 XRP | `0x230007ce32bf00cf0cd6744ae0415151d9392e8a5ab63fdf95ac0abe9e509072`, block 10005185. `checkPayment` accepts it for its invoice, and refuses it for another amount, another payer and another shop |
| Create a token, pay 12.5 of it | token `0xa6e04d3eacc6cc5f18d6fa7cc1d7d20c0e11aa91`, payment `0xde1520866474cb59b30165f4a7f6e4071ed898ee22ede1dec43a8ff1a6dae189`, block 10005187. `checkPayment` reads the transfer from the receipt |
| Sign in with a smart account that exists (ERC-1271) | `0x73ad4ec9e27bb0e50c3064f9a28cb641c2826af1`: verified by its contract, refused when there is no `rpc` to ask |
| viem, through `eip1193Provider` | `0x07052364f6e8c80323f2433df11ac8505e096ac855052004d0c0da8ee7089eee`, success |
| A type 0 transaction | `0x87fd6934a93e675ce070b637f5f3f20ae148ad4978baaa1d1a4c060b1e31a6fb`, success |

The same script passes on Hardhat's local chain (`eip155:31337`, Hardhat 3.25.0).

What it showed: a node answers a transaction it already has with an error ("tx already in mempool" here, "nonce too low" on
Hardhat). A wallet and a site may both submit, so that error is not a failure, and no list of wordings is ever complete.
`sendRaw` asks the node whether it has the transaction instead.

Several nodes answer at one public URL, and they are not always at the same block (two heads were seen at one moment). In one of
five runs a smart account was refused seconds after it was created, because the node that was asked had not seen it yet: afterwards
20 of 20 sign-ins by its owner were accepted and 20 of 20 by a stranger refused. In one, a call timed out: `checkPayment` throws then, which is not a no.

## Smart accounts that do not exist yet (ERC-6492)

One `eth_call`, nothing deployed, nothing sent. On each of nine chains the owner's signature is accepted, a stranger's is
refused, the owner's without the creation code is refused, and with no `rpc` the answer is no: XRPL EVM (`1440000`) and its
testnet (`1449000`), Flare (`14`), Coston2 (`114`), Songbird (`19`), Coston (`16`), Ethereum (`1`), Base (`8453`), Sepolia
(`11155111`).

## XRP Ledger testnet

| What | Result |
|---|---|
| Sign in, with the account's keys read from the ledger (`ledger().accountRoot`) | verified |
| `checkPayment` before the payment is sent | not yet (`pending`) |
| Pay 2.5 XRP with destination tag 4242, submitted by the site (`ledger().submit`) | `57ACA3E00A08591902679B2AA02C94CE577F46005BC7EC694A16B7E573C48023`, validated in ledger 544821 |
| `checkPayment` afterwards, for the invoice and for tag 4243 | paid, and no |
| `checkPayment` of a hash nobody has sent, after its last ledger | never (`pending: false`) |

## Signed for one network, taken by another

A wallet that signs whatever fields a site sets, and that had neither rule of SPEC 5.3, was asked through BYOW for two
signatures on the XRP Ledger testnet (`xrpl:1`, `submit: false`). Its screen called both a payment of 5 XRP on testnet. The site
then submitted them elsewhere, where the same key has the same address. Test money on every network.

| What the site wrote into the request | Where it was submitted | Result |
|---|---|---|
| devnet's `Sequence` and `LastLedgerSequence` | XRP Ledger devnet | `E2F707593BF0DAA5A6C0886CBD8482C6ED7ACF0A912A8D3EEEA359ECE180E451`, `tesSUCCESS`, ledger 570498: 5 XRP delivered |
| Xahau testnet's, and `NetworkID: 21338` | Xahau testnet | `4851F690F5B282ADDAC7849E6EFE441A2B9C23BCB7D6DF63030C77CCBEAEA279`, `tesSUCCESS`, ledger 14982435: 5 XAH delivered |

Mainnet's numbers, or Xahau's `21337`, would have made them payments in real money; that was not tried. With both rules the requests
are refused before any screen, and `byow-check` asks for that (`L1.other-network-refused`). The first rule can be a number written
into the wallet because the networks are so far apart: on that day mainnet was at ledger 109,037,094, testnet at 548,575 and devnet at 570,446.

## Stellar testnet

| What | Result |
|---|---|
| Sign in, with the account's signers read from the ledger | verified |
| Pay 12.5 XLM with the memo "invoice 42" | `cc0b0863f3920fda64ccda9b462f9e67f90d3a3f7dd599587a8250f6a756df3a`, ledger 6284555, 100 stroops. The shop went from 10000 to 10012.5 |
| Submit the same envelope again | accepted, and the shop still has 10012.5 |
| `checkPayment` for the invoice, for another amount, and for a hash nobody has sent | paid, no, and not yet |
| Look up an account nobody has funded | `null`, not an error |

## Bitcoin Core 32.1, regtest

| What | Result |
|---|---|
| Sign in and pay two outputs from native segwit, taproot and nested segwit addresses | mined, at the 3 sat/vB that was asked for (239, 231 and 287 vB) |
| A PSBT with a coin of one wallet (taproot) and a coin of another (segwit), put together by the site | not finished after the first signature, finished after the second, `testmempoolaccept` allowed it, mined |
| The control: the same transaction with one bit of a signature changed | refused for that signature, both times |

Core's `signmessage` does not do BIP-322, so signed messages are checked against the standard's official vectors instead
(`test/bitcoin.test.ts`).

## What `byow-check` asks a person to approve

Signed by funded accounts and submitted for real, to be sure that it can do nothing (SPEC 15):

| Request | The network's answer |
|---|---|
| XRP from an account to itself (XRP Ledger testnet) | `temREDUNDANT`; balance and sequence number unchanged |
| A transaction with one unit of gas (XRPL EVM testnet) | refused: "intrinsic gas too low: gas 1, minimum needed 21000" |
| A payment with sequence number 2 (Stellar testnet) | `tx_bad_seq` |

Not measured: mainnets beyond read-only calls, a real hardware wallet, and Bitcoin's public test networks.
