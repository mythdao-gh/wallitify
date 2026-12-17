/**
 * Wallet registry: live table of registered wallets.
 *
 * A wallet is registered when a tab's stub transfers a port to the content
 * script, which relays it here. The wallet's origin is the *frame origin the
 * stub observed* (supplied by the content script as pageOrigin), never the
 * self-declared manifest URL — the manifest name/icon are display hints only.
 */

export interface RegisteredWallet {
  /** Unique id assigned at registration (corr id from the content script). */
  id: string;
  /** Observed origin of the registering frame. */
  origin: string;
  name: string;
  icon?: string;
  url?: string;
  registeredAt: number;
  /** Monotonic registration order; deterministic tie-break vs Date.now(). */
  seq: number;
  /** Accounts the wallet most recently reported via getAccounts. */
  accounts: string[];
  /** Declared capability flags (UI badges only, never enforcement). */
  capabilities?: { smartAccounts?: boolean | undefined; executionPermissions?: boolean | undefined };
}

export interface WalletRegistryEvents {
  onRegistered?: (wallet: RegisteredWallet) => void;
  onDisconnected?: (wallet: RegisteredWallet) => void;
}

export interface WalletRegistry {
  register(
    w: Omit<RegisteredWallet, "registeredAt" | "accounts" | "seq">,
  ): RegisteredWallet;
  setAccounts(id: string, accounts: string[]): void;
  disconnect(id: string): void;
  get(id: string): RegisteredWallet | undefined;
  /** All live wallets. */
  all(): RegisteredWallet[];
  /** Look up which wallet owns an address (first match; tie-break is the aggregator's job). */
  walletsForAddress(address: string): RegisteredWallet[];
  isBlocked(origin: string, blocked: string[]): boolean;
}

export function createRegistry(
  events: WalletRegistryEvents = {},
): WalletRegistry {
  const wallets = new Map<string, RegisteredWallet>();
  let seq = 0;

  return {
    register(w) {
      seq += 1;
      const wallet: RegisteredWallet = {
        ...w,
        registeredAt: Date.now(),
        seq,
        accounts: [],
      };
      wallets.set(wallet.id, wallet);
      events.onRegistered?.(wallet);
      return wallet;
    },

    setAccounts(id, accounts) {
      const w = wallets.get(id);
      if (w) w.accounts = accounts.map((a) => a.toLowerCase());
    },

    disconnect(id) {
      const w = wallets.get(id);
      if (w) {
        wallets.delete(id);
        events.onDisconnected?.(w);
      }
    },

    get: (id) => wallets.get(id),

    all: () => [...wallets.values()],

    walletsForAddress(address) {
      const a = address.toLowerCase();
      return [...wallets.values()].filter((w) => w.accounts.includes(a));
    },

    isBlocked(origin, blocked) {
      return blocked.includes(origin);
    },
  };
}
