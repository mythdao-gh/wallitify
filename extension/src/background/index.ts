
/**
 * Background service worker entry: wires registry, permissions, aggregator,
 * RPC, approvals, and the wallet router together, and serves content-script
 * ports. All permission enforcement happens in router.ts — this file is
 * plumbing only.
 *
 * Content-script protocol (over chrome.runtime.Port "wallitify-tab"):
 *   -> { kind: "register", corr, meta, pageOrigin }   wallet registration
 *   -> { kind: "dapp",     corr, meta, pageOrigin }   dapp provider attach
 *   -> { kind: <relayed>,  corr, data }               port messages
 *   <- { kind: "register-ack", data: { walletId } }
 *   <- { kind: "wallet-request", corr, data }         WalletRequest to wallet
 *   <- { kind: "dapp-response", corr, data }          DappResponse to dapp
 *   <- { kind: "dapp-event", corr, data }             DappEvent to dapp
 */
import {
  WalletManifestSchema,
  WalletResponseSchema,
  nextId,
  type WalletRequest,
  type DappRequest,
  type DappEvent,
} from "@mythdao/wallet-protocol";
import { createRegistry } from "./registry.js";
import { chromePermissionStore } from "./permissions.js";
import { createAggregator } from "./aggregator.js";
import { chromeConfigStorage } from "./config.js";
import { createRpcClient } from "./rpc.js";
import { createApprovalManager } from "./approvals.js";
import { createWalletRouter } from "./wallet-router.js";
import { routeDappRequest, type RouterDeps } from "./router.js";
import type { PasskeyCeremonyTransport } from "./passkey.js";
import { createAutoliftWallet } from "./autolift-wallet.js";
import { getAutoliftPubkey } from "./autolift-wallet-lite.js";
import { handleUiMessage, isUiMessage } from "./ui-messages.js";

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

const registry = createRegistry({
  onDisconnected: () => {
    void broadcastAccountsChanged();
  },
});
const permissions = chromePermissionStore();
const configStorage = chromeConfigStorage();
const aggregator = createAggregator({
  registry,
  permissions,
  getConfig: () => configStorage.get(),
});

interface TabSession {
  port: chrome.runtime.Port;
  pageOrigin: string;
  channels: Map<string, "wallet" | "dapp">;
  /** wallet corr -> registry id */
  walletIds: Map<string, string>;
  /** dapp corr -> dapp origin (set at channel open) */
  dappOrigins: Map<string, string>;
}

// Routing keys identify individual runtime ports, not browser tab IDs. A tab
// can contain multiple frames, each with its own browser-authenticated origin.
const tabs = new Map<number, TabSession>();
let nextSessionId = 0;

const walletRouter = createWalletRouter({
  sendToWallet(tabId, corr, req) {
    if (tabId === INTERNAL_TAB) {
      const handler = internalWallets.get(corr);
      if (!handler) return;
      void Promise.resolve()
        .then(() => handler(req))
        .then((result) =>
          walletRouter.resolveWalletResponse(tabId, corr, { id: req.id, result }),
        )
        .catch((err: unknown) =>
          walletRouter.resolveWalletResponse(tabId, corr, {
            id: req.id,
            error:
              err instanceof Error
                ? { code: -32603, message: err.message }
                : { code: -32603, message: String(err) },
          }),
        );
      return;
    }
    tabs
      .get(tabId)
      ?.port.postMessage({ kind: "wallet-request", corr, data: req });
  },
});

const approvals = createApprovalManager((id) => {
  // Open the focused approval window (Svelte UI, src/ui/approval).
  const url = chrome.runtime.getURL(
    `src/ui/approval/approval.html?id=${encodeURIComponent(id)}`,
  );
  void chrome.windows.create({
    url,
    type: "popup",
    width: 420,
    height: 640,
    focused: true,
  });
});

// UI channel: popup / options / approval window.
chrome.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
  if (!isUiMessage(msg)) return false;
  void handleUiMessage(
    {
      config: configStorage,
      permissions,
      registry,
      approvals,
      notifyRevocation: (dappOrigin) => broadcastAccountsChangedFor(dappOrigin),
      refreshAutoliftWallet,
    },
    msg,
  ).then(sendResponse);
  return true; // async response
});

function emitToDapp(tabId: number, corr: string, event: DappEvent): void {
  tabs.get(tabId)?.port.postMessage({ kind: "dapp-event", corr, data: event });
}

const pendingCeremonies = new Map<
  string,
  {
    sessionId: number;
    resolve: (r: import("@mythdao/wallet-protocol").PasskeyAssertionResult) => void;
    reject: (e: Error) => void;
  }
>();

const passkeyTransport: PasskeyCeremonyTransport = {
  runCeremony(tabId, req) {
    const session = tabs.get(tabId);
    if (!session) return Promise.reject(new Error("tab session gone"));
    const id = `pk:${Date.now().toString(36)}:${pendingCeremonies.size}`;
    return new Promise((resolve, reject) => {
      pendingCeremonies.set(id, { sessionId: tabId, resolve, reject });
      session.port.postMessage({ kind: "passkey-ceremony", corr: id, data: req });
      setTimeout(() => {
        if (pendingCeremonies.delete(id))
          reject(new Error("passkey ceremony timed out"));
      }, 120_000);
    });
  },
};

// ---------------------------------------------------------------------------
// Internal (built-in) wallets (T-8.9): extension pages cannot host the stub
// (it defines window.ethereum), so built-in wallets register in-process. The
// router reaches them through a sentinel tab id; responses feed the wallet
// router's normal resolution path.
// ---------------------------------------------------------------------------
const INTERNAL_TAB = -1;
const internalWallets = new Map<
  string,
  (req: WalletRequest) => Promise<unknown>
>();

export function registerInternalWallet(
  manifest: { name: string; capabilities?: NonNullable<import("./registry.js").RegisteredWallet["capabilities"]> },
  accounts: string[],
  handler: (req: WalletRequest) => Promise<unknown>,
): string {
  const id = `internal:${internalWallets.size}`;
  const wallet = registry.register({
    id,
    origin: "wallitify://internal",
    name: manifest.name,
    ...(manifest.capabilities ? { capabilities: manifest.capabilities } : {}),
  });
  registry.setAccounts(wallet.id, accounts);
  internalWallets.set(wallet.id, handler);
  return wallet.id;
}

const routerDeps: RouterDeps = {
  passkey: passkeyTransport,
  defaultPasskeyBinding: getAutoliftPubkey,
  registry,
  permissions,
  aggregator,
  getConfig: () => configStorage.get(),
  rpcCall: async (method, params) => {
    const cfg = await configStorage.get();
    const client = createRpcClient({
      urls: [cfg.rpcUrl, ...cfg.fallbackRpcUrls],
    });
    return client.call(method, params);
  },
  walletRouter,
  approvals,
  emitToDapp,
  dappOrigin: (tabId, corr) => tabs.get(tabId)?.dappOrigins.get(corr) ?? null,
  walletChannel: (walletId) => {
    for (const [tabId, session] of tabs) {
      for (const [corr, id] of session.walletIds) {
        if (id === walletId) return { tabId, corr };
      }
    }
    if (internalWallets.has(walletId)) return { tabId: INTERNAL_TAB, corr: walletId };
    return null;
  },
};

// ---------------------------------------------------------------------------
// Port serving
// ---------------------------------------------------------------------------

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "wallitify-tab") return;
  const senderOrigin = port.sender?.origin;
  if (port.sender?.tab?.id === undefined || !senderOrigin || !/^https?:\/\//.test(senderOrigin)) return;
  const tabId = ++nextSessionId;

  const session: TabSession = {
    port,
    pageOrigin: senderOrigin,
    channels: new Map(),
    walletIds: new Map(),
    dappOrigins: new Map(),
  };
  tabs.set(tabId, session);

  port.onMessage.addListener((msg: unknown) => {
    void handleTabMessage(tabId, session, msg).catch((err: unknown) => {
      console.error("[wallitify] tab message error", err);
    });
  });

  port.onDisconnect.addListener(() => {
    for (const [corr, walletId] of session.walletIds) {
      registry.disconnect(walletId);
      walletRouter.dropChannel(tabId, corr);
    }
    tabs.delete(tabId);
  });
});

async function handleTabMessage(
  tabId: number,
  session: TabSession,
  msg: unknown,
): Promise<void> {
  const m = msg as {
    kind?: string;
    corr?: string;
    meta?: unknown;
    data?: unknown;
  };
  if (typeof m.kind !== "string" || typeof m.corr !== "string") return;

  if (m.kind === "passkey-result") {
    const pending = pendingCeremonies.get(m.corr);
    if (!pending || pending.sessionId !== tabId) return;
    pendingCeremonies.delete(m.corr);
    const data = m.data as
      | { result?: import("@mythdao/wallet-protocol").PasskeyAssertionResult; error?: string }
      | undefined;
    if (data?.error) pending.reject(new Error(data.error));
    else if (data?.result) pending.resolve(data.result);
    else pending.reject(new Error("malformed passkey result"));
    return;
  }

  if ((m.kind === "register" || m.kind === "dapp") && session.channels.has(m.corr)) return;
  switch (m.kind) {
    case "register": {
      const parsed = WalletManifestSchema.safeParse(m.meta);
      if (!parsed.success) return;
      const cfg = await configStorage.get();
      const walletOrigin = session.pageOrigin;
      if (
        !walletOrigin ||
        registry.isBlocked(walletOrigin, cfg.blockedWalletOrigins)
      )
        return;

      const wallet = registry.register({
        id: `${tabId}:${m.corr}`,
        origin: walletOrigin,
        name: parsed.data.name,
        ...(parsed.data.icon !== undefined ? { icon: parsed.data.icon } : {}),
        ...(parsed.data.url !== undefined ? { url: parsed.data.url } : {}),
        ...(parsed.data.capabilities ? { capabilities: parsed.data.capabilities } : {}),
      });
      session.channels.set(m.corr, "wallet");
      session.walletIds.set(m.corr, wallet.id);
      session.port.postMessage({
        kind: "register-ack",
        data: { walletId: wallet.id },
      });
      void primeWalletAccounts(tabId, m.corr, wallet.id);
      return;
    }

    case "dapp": {
      session.channels.set(m.corr, "dapp");
      session.dappOrigins.set(m.corr, session.pageOrigin);
      const cfg = await configStorage.get();
      emitToDapp(tabId, m.corr, {
        type: "connect",
        info: { chainId: `0x${cfg.chainId.toString(16)}` },
      });
      return;
    }

    default: {
      const role = session.channels.get(m.corr);
      if (role === "wallet") {
        const res = WalletResponseSchema.safeParse(m.data);
        if (res.success)
          walletRouter.resolveWalletResponse(tabId, m.corr, res.data);
      } else if (role === "dapp") {
        await routeDappRequest(
          routerDeps,
          tabId,
          m.corr,
          m.data as DappRequest,
          (response) => {
            session.port.postMessage({
              kind: "dapp-response",
              corr: m.corr,
              data: response,
            });
          },
        );
      }
    }
  }
}

async function primeWalletAccounts(
  tabId: number,
  corr: string,
  walletId: string,
): Promise<void> {
  const req: WalletRequest = { id: nextId(), kind: "getAccounts" };
  try {
    const result = await walletRouter.sendWalletRequest(tabId, corr, req);
    if (Array.isArray(result)) {
      registry.setAccounts(
        walletId,
        result.filter((a): a is string => typeof a === "string"),
      );
    }
  } catch {
    // wallet may reject getAccounts before user unlocks; accounts stay empty
  }
}

async function broadcastAccountsChanged(): Promise<void> {
  for (const origin of dappOriginsWithChannels()) {
    await broadcastAccountsChangedFor(origin);
  }
}

function dappOriginsWithChannels(): string[] {
  const origins = new Set<string>();
  for (const session of tabs.values()) {
    for (const origin of session.dappOrigins.values()) origins.add(origin);
  }
  return [...origins];
}

async function broadcastAccountsChangedFor(origin: string): Promise<void> {
  const merged = await aggregator.mergedAccounts(origin);
  const accounts = merged.map((m) => m.address) as `0x${string}`[];
  for (const [tabId, session] of tabs) {
    for (const [corr, role] of session.channels) {
      if (role !== "dapp") continue;
      if (session.dappOrigins.get(corr) !== origin) continue;
      emitToDapp(tabId, corr, { type: "accountsChanged", accounts });
    }
  }
}

// Built-in wallet startup: the AutoLift Cell wallet registers itself when a Store
// address is configured (settings → autoliftStore; empty disables it). Registration
// is reactive: changing the setting re-registers the wallet without a restart.
let autoliftWalletId: string | null = null;
async function refreshAutoliftWallet(): Promise<void> {
  if (autoliftWalletId) {
    internalWallets.delete(autoliftWalletId);
    registry.disconnect(autoliftWalletId);
    autoliftWalletId = null;
  }
  const cfg = await configStorage.get();
  const bundler = cfg.bundlers[String(cfg.chainId)]?.url;
  // Lazy import: if the wallet module (noble/adapters chain) ever fails to load,
  // the background still comes up and the failure is scoped to this wallet.
  const wallet = await createAutoliftWallet({
    storeAddress: cfg.autoliftStore,
    chainId: cfg.chainId,
    rpcUrl: cfg.rpcUrl,
    ...(bundler ? { bundlerUrl: bundler } : {}),
  });
  if (wallet) {
    autoliftWalletId = registerInternalWallet(
      { name: wallet.name, capabilities: { smartAccounts: true } },
      wallet.accounts,
      wallet.handler,
    );
  }
}
void refreshAutoliftWallet().catch((err: unknown) =>
  console.error("[wallitify] autolift wallet init failed", err),
);
