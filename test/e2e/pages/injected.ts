// What an EVM extension puts in every page (EIP-6963), holding a published key and asking nobody. It starts on another chain
// and does not know the XRPL EVM, as most extensions people have do not.
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount("0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318");
const known = new Set([1]);
let chain = 1;
const refuse = (code: number, message: string) => Promise.reject(Object.assign(new Error(message), { code }));
const provider = {
  async request({ method, params = [] }: { method: string; params?: any[] }): Promise<unknown> {
    switch (method) {
      case "eth_chainId":
        return "0x" + chain.toString(16);
      case "eth_requestAccounts":
      case "eth_accounts":
        return [account.address.toLowerCase()];
      case "wallet_switchEthereumChain": {
        const id = Number(params[0].chainId);
        if (!known.has(id)) return refuse(4902, "Unrecognized chain ID");
        chain = id;
        return null;
      }
      case "wallet_addEthereumChain":
        known.add(Number(params[0].chainId));
        (window as any).added = params[0];
        return null;
      case "personal_sign":
        return account.signMessage({ message: { raw: params[0] } });
      case "eth_sendTransaction":
        return "0x" + "ab".repeat(32);
      default:
        return refuse(4200, "not supported");
    }
  },
};
const announce = () =>
  window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info: { uuid: "350670db-19fa-4704-a166-e52e178b59d2", name: "Some Extension", icon: "data:image/png;base64,AAAA", rdns: "extension.example" }, provider }) }));
window.addEventListener("eip6963:requestProvider", announce);
announce();
