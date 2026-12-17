/**
 * Wallitify in-page stub. Dependency-free, runs in the MAIN world at
 * document_start. Responsibilities:
 *   1. Expose window.wallitify.register() for web wallets / userscripts.
 *   2. Install window.ethereum as a merged-provider shell.
 *   3. Create MessageChannels and transfer one end to the content script.
 *
 * It performs NO permission checks and holds NO accounts — it is a dumb
 * conduit. All enforcement lives in the extension background.
 */
import {
  transferPortToContent,
  onContentMessage,
  MSG_REGISTER_PORT,
  MSG_DAPP_PORT,
  MSG_REGISTER_ACK,
  MSG_WALLET_EVENT,
  type PortEnvelope,
} from "./transport.js";
import { InjectedProvider } from "./provider.js";
import { installPasskeyCeremony } from "./passkey.js";

export interface WalletRegistrationMeta {
  name: string;
  icon?: string;
  url?: string;
  capabilities?: { smartAccounts?: boolean; executionPermissions?: boolean };
}

/** Wallet-side session handle returned by window.wallitify.register(). */
export interface WalletSession {
  /** Port the wallet listens on for WalletRequests. */
  readonly port: MessagePort;
  /** Promise resolving once the extension acks registration. */
  readonly ack: Promise<{ walletId: string }>;
  /** Tear down the registration. */
  close(): void;
}

export interface WallitifyApi {
  readonly apiVersion: 1;
  register(meta: WalletRegistrationMeta): WalletSession;
}

function install(): void {
  // Guard against double-install (e.g. userscript races, extension reinjection).
  // SAFETY: Window has no index signature; we read a single optional custom
  // property and validate it with a type guard before use.
  const existing = (window as unknown as Record<string, unknown>)["wallitify"];
  if (
    existing &&
    typeof existing === "object" &&
    (existing as WallitifyApi).apiVersion === 1
  ) {
    return;
  }

  // ---- Dapp-facing merged provider ------------------------------------
  const dappChannel = new MessageChannel();
  const provider = new InjectedProvider(dappChannel.port1);
  transferPortToContent(MSG_DAPP_PORT, dappChannel.port2);
  exposeProvider(provider);

  // ---- Wallet registration API -----------------------------------------
  const api: WallitifyApi = {
    apiVersion: 1,
    register(meta: WalletRegistrationMeta): WalletSession {
      if (!meta || typeof meta.name !== "string" || meta.name.length === 0) {
        throw new TypeError("wallitify.register: meta.name is required");
      }
      const channel = new MessageChannel();
      const cleanMeta: WalletRegistrationMeta = { name: meta.name };
      if (meta.icon !== undefined) cleanMeta.icon = meta.icon;
      if (meta.url !== undefined) cleanMeta.url = meta.url;
      if (meta.capabilities !== undefined) cleanMeta.capabilities = meta.capabilities;

      let ackResolve!: (v: { walletId: string }) => void;
      let ackReject!: (e: unknown) => void;
      const ack = new Promise<{ walletId: string }>((res, rej) => {
        ackResolve = res;
        ackReject = rej;
      });
      // Prevent unhandled rejection if the wallet never awaits ack.
      ack.catch(() => {});

      const unsubscribe = onContentMessage(
        (env: PortEnvelope, ports: readonly MessagePort[]) => {
          if (env.type !== MSG_REGISTER_ACK) return;
          const data = env.data as { walletId?: unknown } | undefined;
          if (data && typeof data.walletId === "string") {
            ackResolve({ walletId: data.walletId });
          } else {
            ackReject(new Error("wallitify: malformed registration ack"));
          }
          // Once acked, this registration's reverse port (if any) belongs to
          // the wallet session; route subsequent wallet events to it.
          if (ports.length > 0 && ports[0]) {
            channel.port1.postMessage({ __wallitifyReversePort: true });
            // The reverse port is handed to the wallet via a message on its
            // own session port so the SDK can pick it up.
            try {
              channel.port1.postMessage({ type: "wallitify:reverse-port" }, [
                ports[0],
              ]);
            } catch {
              // transfer may fail if already neutered; ignore
            }
          }
          unsubscribe();
        },
      );

      transferPortToContent(MSG_REGISTER_PORT, channel.port2, cleanMeta);

      return {
        port: channel.port1,
        ack,
        close() {
          try {
            channel.port1.close();
          } catch {
            // already closed
          }
        },
      };
    },
  };

  Object.defineProperty(window, "wallitify", {
    value: api,
    writable: false,
    configurable: false,
    enumerable: false,
  });
}

function exposeProvider(provider: InjectedProvider): void {
  // SAFETY: Window has no index signature; all reads/writes of the custom
  // `ethereum`/`providers` slots below are guarded with runtime shape checks.
  const w = window as unknown as Record<string, unknown>;
  const existing = w["ethereum"];
  if (existing && typeof existing === "object") {
    // Respect an existing provider but make Wallitify reachable. EIP-6963
    // is out of scope for v1; multi-provider coexistence goes through
    // `window.ethereum.providers`.
    const e = existing as Record<string, unknown>;
    if (Array.isArray(e["providers"])) {
      (e["providers"] as unknown[]).push(provider);
    } else {
      e["providers"] = [existing, provider];
    }
  } else {
    Object.defineProperty(window, "ethereum", {
      value: provider,
      writable: false,
      configurable: true, // allow a hard override by the page if truly needed
      enumerable: false,
    });
  }

  window.dispatchEvent(new Event("ethereum#initialized"));
  window.dispatchEvent(
    new CustomEvent("wallitify:provider", { detail: { apiVersion: 1 } }),
  );
}

// Wallet events from the extension are forwarded onto sessions by the SDK;
// the stub only needs to listen for envelopes so registrations get acked.
onContentMessage((env) => {
  if (env.type === MSG_WALLET_EVENT) {
    // Reserved for future stub-level wallet event fan-out. The SDK receives
    // wallet events over the reverse port transferred at ack time.
  }
});

install();
installPasskeyCeremony();

export { InjectedProvider } from "./provider.js";
export * from "./transport.js";
