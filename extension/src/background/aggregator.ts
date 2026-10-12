/**
 * Aggregator/router: builds the merged account list for a dapp origin and
 * routes each request to the wallet that owns the `from` address.
 *
 * Merging rule (PLAN.md): the merged provider exposes the union of accounts
 * from all wallets the dapp origin has permission to see. When two wallets
 * expose the same address, the dapp's `preferredWallets` setting wins;
 * otherwise the most-recently-registered wallet is used.
 */

import type { WalletRegistry, RegisteredWallet } from "./registry.js";
import type { PermissionStore } from "./permissions.js";
import type { WallitifyConfig } from "./config.js";

export interface AggregatorDeps {
  registry: WalletRegistry;
  permissions: PermissionStore;
  getConfig: () => Promise<WallitifyConfig>;
}

export interface MergedAccount {
  address: string;
  walletId: string;
  walletOrigin: string;
  walletName: string;
}

export interface Aggregator {
  /** Union of permitted accounts across all live wallets, one entry each. */
  mergedAccounts(dappOrigin: string): Promise<MergedAccount[]>;
  /**
   * Resolve which wallet should handle a request for `address` from
   * `dappOrigin`, honoring preferred-wallets then recency. Null when the
   * address is not permitted/known.
   */
  route(dappOrigin: string, address: string): Promise<RegisteredWallet | null>;
}

export function createAggregator(deps: AggregatorDeps): Aggregator {
  const { registry, permissions, getConfig } = deps;

  async function permitted(dappOrigin: string): Promise<MergedAccount[]> {
    const out: MergedAccount[] = [];
    for (const wallet of registry.all()) {
      const visible = await permissions.visibleAccounts(
        dappOrigin,
        wallet.origin,
      );
      const live = wallet.accounts.filter((a) => visible.includes(a));
      for (const address of live) {
        out.push({
          address,
          walletId: wallet.id,
          walletOrigin: wallet.origin,
          walletName: wallet.name,
        });
      }
    }
    return out;
  }

  return {
    async mergedAccounts(dappOrigin) {
      const all = await permitted(dappOrigin);
      const seen = new Set<string>();
      const merged: MergedAccount[] = [];
      for (const entry of all) {
        const key = entry.address.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        // Resolve through route() so the surviving entry is the routed one.
        const winner = await this.route(dappOrigin, entry.address);
        merged.push({
          address: entry.address,
          walletId: winner?.id ?? entry.walletId,
          walletOrigin: winner?.origin ?? entry.walletOrigin,
          walletName: winner?.name ?? entry.walletName,
        });
      }
      return merged;
    },

    async route(dappOrigin, address) {
      const addr = address.toLowerCase();
      // Candidates: live wallets that hold the address AND for which the
      // dapp has a grant for this account.
      const candidates: RegisteredWallet[] = [];
      for (const w of registry.walletsForAddress(addr)) {
        if (await permissions.isGranted(dappOrigin, w.origin, addr, "*")) {
          candidates.push(w);
        } else if (
          await permissions.isGranted(
            dappOrigin,
            w.origin,
            addr,
            "eth_accounts",
          )
        ) {
          candidates.push(w);
        }
      }
      if (candidates.length === 0) return null;
      if (candidates.length === 1) return candidates[0]!;

      const config = await getConfig();
      const preferred = config.perDapp[dappOrigin]?.preferredWallets ?? [];
      for (const prefOrigin of preferred) {
        const hit = candidates.find((w) => w.origin === prefOrigin);
        if (hit) return hit;
      }
      // Default: most recently registered wins (deterministic seq ordering).
      return candidates.reduce((a, b) => (a.seq >= b.seq ? a : b));
    },
  };
}
