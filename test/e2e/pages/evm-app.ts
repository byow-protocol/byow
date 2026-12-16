// Two EVM apps on one page, written the way their authors would write them: one for viem, one for ethers. The only line that
// knows about BYOW is the one that makes the provider. `?wallet=` names the wallet.
import { BrowserProvider, verifyMessage as ethersVerify } from "ethers";
import { createWalletClient, custom, defineChain, parseEther, verifyMessage, verifyTypedData } from "viem";
import { ByowWallet } from "../../../src/index.js";
import { eip1193Provider } from "../../../src/evm/provider.js";
import { evmVerified } from "../../../src/evm/verify.js";

const SHOP = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const wallet = new URLSearchParams(location.search).get("wallet")!;
const rpc = `${location.origin}/rpc`;
const newProvider = () => eip1193Provider(new ByowWallet(wallet, { profiles: [evmVerified({ origin: location.origin })] }), { chains: { "eip155:1449000": rpc } });

const chain = defineChain({ id: 1449000, name: "XRPL EVM Testnet", nativeCurrency: { name: "XRP", symbol: "XRP", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const viem = createWalletClient({ chain, transport: custom(newProvider()) });
const ethers = new BrowserProvider(newProvider());
const typed = { domain: { name: "Shop", chainId: 1449000 }, types: { Order: [{ name: "what", type: "string" }, { name: "price", type: "uint256" }] }, primaryType: "Order", message: { what: "tea", price: 5n } } as const;

const actions: Record<string, () => Promise<unknown>> = {
  "viem-connect": () => viem.requestAddresses(),
  "viem-sign": async () => {
    const [address] = await viem.getAddresses();
    const signature = await viem.signMessage({ account: address!, message: "gm 😀" });
    return { valid: await verifyMessage({ address: address!, message: "gm 😀", signature }) };
  },
  "viem-typed": async () => {
    const [address] = await viem.getAddresses();
    const signature = await viem.signTypedData({ account: address!, ...typed });
    return { valid: await verifyTypedData({ address: address!, ...typed, signature }) };
  },
  "viem-send": async () => {
    const [address] = await viem.getAddresses();
    return { hash: await viem.sendTransaction({ account: address!, to: SHOP, value: parseEther("0.5") }) };
  },
  "ethers-connect": async () => [await (await ethers.getSigner()).getAddress()],
  "ethers-sign": async () => {
    const signer = await ethers.getSigner();
    return { valid: ethersVerify("gm 😀", await signer.signMessage("gm 😀")) === (await signer.getAddress()) };
  },
  "ethers-send": async () => {
    const tx = await (await ethers.getSigner()).sendTransaction({ to: SHOP, value: parseEther("0.5") });
    return { hash: tx.hash };
  },
  // The control: a window nobody asked for. A browser whose blocker is on gives null.
  blocker: async () => ({ blocked: await new Promise((r) => setTimeout(() => r(window.open("about:blank") === null), 7000)) }),
};

const out = document.getElementById("out")!;
for (const [name, act] of Object.entries(actions)) {
  const b = document.createElement("button");
  b.id = b.textContent = name;
  b.onclick = () => {
    out.textContent = "";
    act().then(
      (r) => (out.textContent = JSON.stringify(r)),
      (e: { code?: unknown; message?: unknown; cause?: { code?: unknown } }) => (out.textContent = JSON.stringify({ error: String(e.message), code: e.code ?? e.cause?.code })),
    );
  };
  document.body.append(b);
}
