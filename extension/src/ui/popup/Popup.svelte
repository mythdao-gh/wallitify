<script lang="ts">
  import { onMount } from "svelte";
  import { Button, Card, Divider, ListItem } from "m3-svelte";
  import type { UiResponse, UiState } from "../../background/ui-messages.js";

  interface GrantRow {
    dappOrigin: string;
    walletOrigin: string;
    account: string;
  }

  let walletState = $state<UiState | null>(null);
  let grants = $state<GrantRow[]>([]);
  let currentOrigin = $state<string | null>(null);
  let error = $state<string | null>(null);

  function send(msg: Record<string, unknown>): Promise<UiResponse> {
    return chrome.runtime.sendMessage(msg) as Promise<UiResponse>;
  }

  async function refresh(): Promise<void> {
    const res = await send({ kind: "getState" });
    if (res.ok && res.state) walletState = res.state;
    else if (!res.ok) error = res.error;

    const g = await send({ kind: "getPermissions" });
    if (g.ok && g.grants) {
      grants = g.grants.map((x) => ({
        dappOrigin: x.dappOrigin,
        walletOrigin: x.walletOrigin,
        account: x.account,
      }));
    }
  }

  async function revoke(row: GrantRow): Promise<void> {
    await send({
      kind: "revoke",
      dappOrigin: row.dappOrigin,
      walletOrigin: row.walletOrigin,
      account: row.account,
    });
    await refresh();
  }

  async function revokeAllForSite(): Promise<void> {
    if (!currentOrigin) return;
    await send({ kind: "revokeAll", dappOrigin: currentOrigin });
    await refresh();
  }

  function openOptions(): void {
    void chrome.runtime.openOptionsPage();
  }

  onMount(() => {
    void (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        currentOrigin = tab?.url ? new URL(tab.url).origin : null;
      } catch {
        currentOrigin = null;
      }
      await refresh();
    })();
  });

  const siteGrants = $derived(
    currentOrigin ? grants.filter((g) => g.dappOrigin === currentOrigin) : [],
  );
  const totalAccounts = $derived(
    walletState ? walletState.wallets.reduce((n, w) => n + w.accounts.length, 0) : 0,
  );
</script>

<main>
  <h1 class="headline">Wallitify</h1>

  {#if error}
    <p class="error">{error}</p>
  {/if}

  <Card variant="filled">
    <div class="section">
      <h2 class="title">Connected wallets</h2>
      {#if walletState && walletState.wallets.length > 0}
        {#each walletState.wallets as wallet (wallet.id)}
          <ListItem
            headline={wallet.name}
            supporting="{wallet.origin} — {wallet.accounts.length} account(s)"
          />
        {/each}
        <p class="caption">{totalAccounts} account(s) merged into one provider</p>
      {:else}
        <p class="empty">No web wallets registered. Visit a Wallitify-enabled wallet.</p>
      {/if}
    </div>
  </Card>

  <Card variant="filled">
    <div class="section">
      <h2 class="title">This site</h2>
      {#if currentOrigin}
        <p class="caption">{currentOrigin}</p>
        {#if siteGrants.length > 0}
          {#each siteGrants as g (g.dappOrigin + g.walletOrigin + g.account)}
            <ListItem
              headline={g.account}
              supporting={g.walletOrigin}
            >
              {#snippet trailing()}
                <Button variant="text" onclick={() => revoke(g)}>Revoke</Button>
              {/snippet}
            </ListItem>
          {/each}
          <Button variant="outlined" onclick={() => revokeAllForSite()}>
            Disconnect site
          </Button>
        {:else}
          <p class="empty">No permissions granted to this site.</p>
        {/if}
      {:else}
        <p class="empty">No active tab.</p>
      {/if}
    </div>
  </Card>

  <Divider />

  <div class="footer">
    <Button variant="text" onclick={openOptions}>Settings</Button>
  </div>
</main>

<style>
  main {
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .headline {
    font-size: 1.25rem;
    margin: 0;
  }
  .title {
    font-size: 0.95rem;
    margin: 0 0 4px;
  }
  .section {
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .caption {
    font-size: 0.8rem;
    opacity: 0.75;
    margin: 0;
    word-break: break-all;
  }
  .empty {
    font-size: 0.85rem;
    opacity: 0.6;
    margin: 4px 0;
  }
  .error {
    color: var(--m3-scheme-error, #b3261e);
    font-size: 0.85rem;
  }
  .footer {
    display: flex;
    justify-content: flex-end;
  }
</style>
