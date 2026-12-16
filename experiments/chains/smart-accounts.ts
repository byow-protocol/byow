// A smart account that has not been created yet signs in (ERC-6492), on every chain below, with read-only calls: nothing is sent and
// nothing is paid. Its owner is a key derived in public here.
import { concat, encodeAbiParameters, getContractAddress, keccak256, pad, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DEFAULT_RPC } from "../../src/evm/signer.js";
import { evmChainName } from "../../src/evm/profile.js";
import { verifySignIn } from "../../src/evm/verify.js";
import { signInText } from "../../src/signin.js";
import { TEST_ACCOUNT } from "./contracts.js";

const owner = privateKeyToAccount(keccak256("0x62796f77"));
const FACTORY = "0x4e59b44847b379578588920cA78FbF26c0B4956C"; // the CREATE2 deployer most chains have
const MAGIC = "0x6492649264926492649264926492649264926492649264926492649264926492";
const origin = "https://site.example";
const challenge = "0123456789abcdef0123456789abcdef";
const initCode = concat([TEST_ACCOUNT, pad(owner.address)]);
const salt = pad("0x01");
const address = getContractAddress({ opcode: "CREATE2", from: FACTORY, salt, bytecode: initCode });
const wrap = (signature: Hex) => concat([encodeAbiParameters([{ type: "address" }, { type: "bytes" }, { type: "bytes" }], [FACTORY, concat([salt, initCode]), signature]), MAGIC]);

const chains = { ...DEFAULT_RPC, "eip155:1": "https://ethereum-rpc.publicnode.com", "eip155:8453": "https://mainnet.base.org", "eip155:11155111": "https://ethereum-sepolia-rpc.publicnode.com" };
for (const [chain, rpc] of Object.entries(chains)) {
  const message = signInText({ origin, blockchain: "Ethereum", address, reference: chain.slice(7), challenge, issuedAt: new Date().toISOString() });
  const mine = await owner.signMessage({ message });
  const stranger = await privateKeyToAccount(keccak256("0x01")).signMessage({ message });
  const ok = async (signature: Hex, o: object = { rpc }) => (await verifySignIn({ message, signature }, { origin, chain, challenge, ...o })).ok;
  try {
    console.log(`${chain} (${evmChainName(chain)})`.padEnd(46), "its owner", await ok(wrap(mine)), "| a stranger", await ok(wrap(stranger)), "| without the creation code", await ok(mine), "| with nobody to ask", await ok(wrap(mine), {}));
  } catch (e) {
    console.log(`${chain} (${evmChainName(chain)})`.padEnd(46), "the node did not answer:", (e as Error).message.slice(0, 120));
  }
}
