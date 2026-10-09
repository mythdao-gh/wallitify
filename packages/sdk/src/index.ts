export { registerWallet, type RegisterOptions, type RegisteredWallet } from "./register.js";
export { serveSession, type Session, type SessionOptions, type WalletHandler } from "./session.js";
export {
  toEip1193,
  getProvider,
  getSigner,
  globalRpcProvider,
  requestOverPort,
  WallitifySigner,
  type SessionRequest,
} from "./ethers.js";
export type { WalletRequest, WalletEvent } from "@gkgo/wallet-protocol";
