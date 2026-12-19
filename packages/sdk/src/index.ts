export {
  registerWallet,
  type RegisterOptions,
  type RegisteredWallet,
} from "./register.js";
export {
  serveSession,
  type Session,
  type SessionOptions,
  type WalletHandler,
} from "./session.js";
export {
  toEip1193,
  getProvider,
  getSigner,
  globalRpcProvider,
  requestOverPort,
  WallitifySigner,
  type SessionRequest,
} from "./ethers.js";
// Re-exported from @mythdao/wallet-adapters: the signer->wallet translation
// layer now lives there; these stay for backward compatibility.
export {
  signerAdapter,
  fromEthersWallet,
  rpcProvider,
  type SignerAccount,
  type SignerAdapterOptions,
} from "@mythdao/wallet-adapters";
export type { WalletRequest, WalletEvent } from "@mythdao/wallet-protocol";
