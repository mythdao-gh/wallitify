/**
 * Wallet request router: correlates outbound WalletRequests (sent to a
 * wallet's page-side session port via the content-script relay) with their
 * WalletResponses, with timeouts.
 */
import {
  ErrorCodes,
  ProtocolError,
  type WalletRequest,
  type WalletResponse,
} from "@mythdao/wallet-protocol";

export const WALLET_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

export interface WalletRouterDeps {
  /** Deliver a request to a wallet channel (tabId + corr identify the port). */
  sendToWallet(tabId: number, corr: string, req: WalletRequest): void;
  timeoutMs?: number;
}

export interface WalletRouter {
  sendWalletRequest(
    tabId: number,
    corr: string,
    req: WalletRequest,
  ): Promise<unknown>;
  /** Called when a wallet response arrives from the relay. */
  resolveWalletResponse(tabId: number, corr: string, res: WalletResponse): void;
  /** Fail all pending requests for a channel (e.g. on disconnect). */
  dropChannel(tabId: number, corr: string): void;
}

export function createWalletRouter(deps: WalletRouterDeps): WalletRouter {
  const timeout = deps.timeoutMs ?? WALLET_REQUEST_TIMEOUT_MS;
  const pendingMap = new Map<
    string,
    {
      resolve: (v: unknown) => void;
      reject: (e: unknown) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  function key(tabId: number, corr: string, id: string): string {
    return `${tabId}|${corr}|${id}`;
  }

  return {
    sendWalletRequest(tabId, corr, req) {
      const k = key(tabId, corr, req.id);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingMap.delete(k);
          reject(
            new ProtocolError(ErrorCodes.Timeout, "Wallet request timed out"),
          );
        }, timeout);
        pendingMap.set(k, { resolve, reject, timer });
        deps.sendToWallet(tabId, corr, req);
      });
    },

    resolveWalletResponse(tabId, corr, res) {
      const k = key(tabId, corr, res.id);
      const entry = pendingMap.get(k);
      if (!entry) return;
      clearTimeout(entry.timer);
      pendingMap.delete(k);
      if (res.error) {
        entry.reject(
          new ProtocolError(res.error.code, res.error.message, res.error.data),
        );
      } else {
        entry.resolve(res.result);
      }
    },

    dropChannel(tabId, corr) {
      const prefix = `${tabId}|${corr}|`;
      for (const [k, entry] of pendingMap) {
        if (k.startsWith(prefix)) {
          clearTimeout(entry.timer);
          pendingMap.delete(k);
          entry.reject(
            new ProtocolError(ErrorCodes.Disconnected, "Wallet disconnected"),
          );
        }
      }
    },
  };
}
