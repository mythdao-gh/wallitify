/** Extension configuration, stored in chrome.storage.sync. */

export interface WallitifyConfig {
  /** Global RPC URL used for read-only chain access and gas/balance lookups. */
  rpcUrl: string;
  /** Tried in order when rpcUrl fails. */
  fallbackRpcUrls: string[];
  /** Active chain for the merged provider. */
  chainId: number;
  /** Remember signing approvals for the rest of the browser session. */
  sessionRememberApprovals: boolean;
  /** Wallet origins never allowed to register. */
  blockedWalletOrigins: string[];
  /** Per-dapp settings keyed by dapp origin. */
  perDapp: Record<string, { preferredWallets: string[] }>;
  /**
   * Per-chain ERC-4337 bundler (and optional paymaster), keyed by decimal
   * chain id. Smart wallets use these as the write path; rpcUrl stays reads.
   */
  bundlers: Record<string, { url: string; paymasterUrl?: string }>;
  /** AutoLift Store address — when set, the built-in Cell wallet registers. */
  autoliftStore: string;
}

export const DEFAULT_CONFIG: WallitifyConfig = {
  rpcUrl: "https://eth.llamarpc.com",
  fallbackRpcUrls: [],
  chainId: 1,
  sessionRememberApprovals: false,
  blockedWalletOrigins: [],
  perDapp: {},
  bundlers: {},
  autoliftStore: "",
};

export interface ConfigStorage {
  get(): Promise<WallitifyConfig>;
  set(patch: Partial<WallitifyConfig>): Promise<WallitifyConfig>;
}

/** chrome.storage.sync-backed config store. */
export function chromeConfigStorage(): ConfigStorage {
  return {
    async get() {
      const raw = await chrome.storage.sync.get("config");
      return {
        ...DEFAULT_CONFIG,
        ...(raw["config"] as Partial<WallitifyConfig> | undefined),
      };
    },
    async set(patch) {
      const current = await this.get();
      const next = { ...current, ...patch };
      await chrome.storage.sync.set({ config: next });
      return next;
    },
  };
}

/** In-memory config store for tests. */
export function memoryConfigStorage(
  initial?: Partial<WallitifyConfig>,
): ConfigStorage {
  let current: WallitifyConfig = { ...DEFAULT_CONFIG, ...initial };
  return {
    get: () => Promise.resolve(current),
    set: (patch) => {
      current = { ...current, ...patch };
      return Promise.resolve(current);
    },
  };
}
