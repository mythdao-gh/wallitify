/**
 * Permission store: the single source of truth for what each dapp origin may
 * see and do, per wallet origin and per account.
 *
 * Key shape: `${dappOrigin}|${walletOrigin}|${account}` → grant record.
 * Enforcement happens only here and in the background; the page stub and
 * content script perform no permission logic.
 */

export interface PermissionGrant {
  dappOrigin: string;
  walletOrigin: string;
  account: string;
  /** Methods this grant covers, e.g. ["eth_accounts", "personal_sign"]. */
  methods: string[];
  approvedAt: number;
}

export interface AuditEntry {
  at: number;
  action: "granted" | "revoked" | "revokeAll";
  dappOrigin: string;
  walletOrigin?: string;
  account?: string;
  methods?: string[];
}

const MAX_AUDIT = 500;

export function grantKey(
  dappOrigin: string,
  walletOrigin: string,
  account: string,
): string {
  return `${dappOrigin}|${walletOrigin}|${account.toLowerCase()}`;
}

export interface PermissionStore {
  grant(grant: PermissionGrant): Promise<void>;
  /** True if a grant exists covering `method` (or "*") for the triple. */
  isGranted(
    dappOrigin: string,
    walletOrigin: string,
    account: string,
    method: string,
  ): Promise<boolean>;
  /** All accounts visible to a dapp from a given wallet. */
  visibleAccounts(dappOrigin: string, walletOrigin: string): Promise<string[]>;
  /** All grants for a dapp (grouped by wallet origin by the caller). */
  grantsForDapp(dappOrigin: string): Promise<PermissionGrant[]>;
  revoke(
    dappOrigin: string,
    walletOrigin: string,
    account: string,
  ): Promise<void>;
  revokeAll(dappOrigin: string): Promise<void>;
  audit(): Promise<AuditEntry[]>;
}

interface StoreState {
  grants: Record<string, PermissionGrant>;
  audit: AuditEntry[];
}

/** chrome.storage.local-backed permission store. */
export function chromePermissionStore(): PermissionStore {
  async function load(): Promise<StoreState> {
    const raw = await chrome.storage.local.get(["grants", "audit"]);
    return {
      grants:
        (raw["grants"] as Record<string, PermissionGrant> | undefined) ?? {},
      audit: (raw["audit"] as AuditEntry[] | undefined) ?? [],
    };
  }
  async function save(state: StoreState): Promise<void> {
    await chrome.storage.local.set({
      grants: state.grants,
      audit: state.audit,
    });
  }
  return makeStore(load, save);
}

/** In-memory permission store for tests. */
export function memoryPermissionStore(): PermissionStore {
  let state: StoreState = { grants: {}, audit: [] };
  return makeStore(
    () => Promise.resolve(state),
    (s) => {
      state = s;
      return Promise.resolve();
    },
  );
}

function makeStore(
  load: () => Promise<StoreState>,
  save: (s: StoreState) => Promise<void>,
): PermissionStore {
  function pushAudit(state: StoreState, entry: AuditEntry): void {
    state.audit.push(entry);
    if (state.audit.length > MAX_AUDIT)
      state.audit.splice(0, state.audit.length - MAX_AUDIT);
  }

  return {
    async grant(grant) {
      const state = await load();
      state.grants[
        grantKey(grant.dappOrigin, grant.walletOrigin, grant.account)
      ] = {
        ...grant,
        account: grant.account.toLowerCase(),
      };
      pushAudit(state, {
        at: Date.now(),
        action: "granted",
        dappOrigin: grant.dappOrigin,
        walletOrigin: grant.walletOrigin,
        account: grant.account,
        methods: grant.methods,
      });
      await save(state);
    },

    async isGranted(dappOrigin, walletOrigin, account, method) {
      const state = await load();
      const g = state.grants[grantKey(dappOrigin, walletOrigin, account)];
      if (!g) return false;
      return g.methods.includes("*") || g.methods.includes(method);
    },

    async visibleAccounts(dappOrigin, walletOrigin) {
      const state = await load();
      const prefix = `${dappOrigin}|${walletOrigin}|`;
      return Object.values(state.grants)
        .filter((g) =>
          grantKey(g.dappOrigin, g.walletOrigin, g.account).startsWith(prefix),
        )
        .map((g) => g.account);
    },

    async grantsForDapp(dappOrigin) {
      const state = await load();
      return Object.values(state.grants).filter(
        (g) => g.dappOrigin === dappOrigin,
      );
    },

    async revoke(dappOrigin, walletOrigin, account) {
      const state = await load();
      delete state.grants[grantKey(dappOrigin, walletOrigin, account)];
      pushAudit(state, {
        at: Date.now(),
        action: "revoked",
        dappOrigin,
        walletOrigin,
        account: account.toLowerCase(),
      });
      await save(state);
    },

    async revokeAll(dappOrigin) {
      const state = await load();
      for (const [k, g] of Object.entries(state.grants)) {
        if (g.dappOrigin === dappOrigin) delete state.grants[k];
      }
      pushAudit(state, { at: Date.now(), action: "revokeAll", dappOrigin });
      await save(state);
    },

    async audit() {
      const state = await load();
      return [...state.audit];
    },
  };
}
