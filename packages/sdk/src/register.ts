/**
 * registerWallet: the one-call entry point for web wallets and userscripts.
 *
 *   import { registerWallet } from "@mythdao/wallet-sdk";
 *   const session = await registerWallet({
 *     name: "My Wallet",
 *     icon: "https://mywallet.example/icon.png",
 *     handler: async (req) => { ... },
 *   });
 *
 * The SDK talks to window.wallitify (the extension's in-page stub). If the
 * extension is not installed, registerWallet rejects after a short timeout.
 */
import type { WalletManifest, WalletRequest } from "@mythdao/wallet-protocol";
type Registration = Pick<WalletManifest, "name" | "icon" | "url" | "capabilities">;
import { serveSession, type Session, type SessionOptions } from "./session.js";

export interface RegisterOptions extends SessionOptions {
  name: string;
  icon?: string;
  url?: string;
  capabilities?: Registration["capabilities"];
  /** Handle wallet requests. See docs/WALLET_API.md. */
  handler: (req: WalletRequest) => Promise<unknown>;
  /** How long to wait for the stub to appear, in ms (default 2000). */
  timeoutMs?: number;
}

interface StubApi {
  apiVersion: number;
  register(meta: Registration): {
    port: MessagePort;
    ack: Promise<{ walletId: string }>;
    close(): void;
  };
}

function getStub(): StubApi | null {
  // SAFETY: window.wallitify is installed by the extension stub; we validate
  // the shape before trusting it.
  const w = window as unknown as Record<string, unknown>;
  const api = w["wallitify"];
  if (
    api &&
    typeof api === "object" &&
    (api as StubApi).apiVersion === 1 &&
    typeof (api as StubApi).register === "function"
  ) {
    return api as StubApi;
  }
  return null;
}

function waitForStub(timeoutMs: number): Promise<StubApi> {
  const existing = getStub();
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      const api = getStub();
      if (api) return resolve(api);
      if (Date.now() > deadline) {
        return reject(
          new Error(
            "wallitify: extension stub not found (is the Wallitify extension installed?)",
          ),
        );
      }
      setTimeout(poll, 50);
    };
    poll();
  });
}

export interface RegisteredWallet {
  session: Session;
  /** Extension-assigned wallet id. */
  walletId: string;
}

export async function registerWallet(
  options: RegisterOptions,
): Promise<RegisteredWallet> {
  const stub = await waitForStub(options.timeoutMs ?? 2000);
  const meta: Registration = {
    name: options.name,
  };
  if (options.icon !== undefined) meta.icon = options.icon;
  if (options.url !== undefined) meta.url = options.url;
  if (options.capabilities !== undefined) meta.capabilities = options.capabilities;

  const handle = stub.register(meta);
  const session = serveSession(handle.port, options.handler, {
    ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
  });
  const { walletId } = await handle.ack;
  return { session, walletId };
}
