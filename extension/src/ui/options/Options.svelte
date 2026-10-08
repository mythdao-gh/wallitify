<script lang="ts">
  import { onMount } from "svelte";
  import { Button, Card, Divider, ListItem, Switch, TextFieldOutlined } from "m3-svelte";
  import type { UiResponse } from "../../background/ui-messages.js";
  import type { WallitifyConfig } from "../../background/config.js";
  import type { AuditEntry } from "../../background/permissions.js";

  let config = $state<WallitifyConfig | null>(null);
  let rpcUrlInput = $state("");
  let fallbacksInput = $state("");
  let chainIdInput = $state("");
  let newBlockedOrigin = $state("");
  let audit = $state<AuditEntry[]>([]);
  let saved = $state(false);
  let error = $state<string | null>(null);

  function send(msg: Record<string, unknown>): Promise<UiResponse> {
    return chrome.runtime.sendMessage(msg) as Promise<UiResponse>;
  }

  async function refresh(): Promise<void> {
    const res = await send({ kind: "getConfig" });
    if (res.ok && res.config) {
      config = res.config;
      rpcUrlInput = res.config.rpcUrl;
      fallbacksInput = res.config.fallbackRpcUrls.join("\n");
      chainIdInput = String(res.config.chainId);
    } else if (!res.ok) {
      error = res.error;
    }
    const a = await send({ kind: "getAudit" });
    if (a.ok && a.audit) audit = a.audit.slice(-50).reverse();
  }

  async function save(): Promise<void> {
    const chainId = Number.parseInt(chainIdInput, 10);
    if (!Number.isInteger(chainId) || chainId <= 0) {
      error = "Chain ID must be a positive integer";
      return;
    }
    if (!rpcUrlInput.startsWith("https://") && !rpcUrlInput.startsWith("http://")) {
      error = "RPC URL must be http(s)";
      return;
    }
    const patch = {
      rpcUrl: rpcUrlInput,
      fallbackRpcUrls: fallbacksInput.split("\n").map((s) => s.trim()).filter(Boolean),
      chainId,
    };
    const res = await send({ kind: "setConfig", patch });
    if (res.ok) {
      error = null;
      saved = true;
      setTimeout(() => (saved = false), 2000);
      await refresh();
    } else {
      error = res.error;
    }
  }

  async function toggleRemember(checked: boolean): Promise<void> {
    await send({ kind: "setConfig", patch: { sessionRememberApprovals: checked } });
    await refresh();
  }

  async function addBlocked(): Promise<void> {
    if (!config || !newBlockedOrigin.trim()) return;
    const origin = newBlockedOrigin.trim();
    if (config.blockedWalletOrigins.includes(origin)) return;
    await send({
      kind: "setConfig",
      patch: { blockedWalletOrigins: [...config.blockedWalletOrigins, origin] },
    });
    newBlockedOrigin = "";
    await refresh();
  }

  async function removeBlocked(origin: string): Promise<void> {
    if (!config) return;
    await send({
      kind: "setConfig",
      patch: { blockedWalletOrigins: config.blockedWalletOrigins.filter((o) => o !== origin) },
    });
    await refresh();
  }

  onMount(() => {
    void refresh();
  });
</script>

<main>
  <h1>Wallitify Settings</h1>

  {#if error}<p class="error">{error}</p>{/if}
  {#if saved}<p class="saved">Saved.</p>{/if}

  <Card variant="filled">
    <section>
      <h2>Network</h2>
      <TextFieldOutlined label="Global RPC URL" bind:value={rpcUrlInput} />
      <TextFieldOutlined label="Fallback RPC URLs (one per line)" bind:value={fallbacksInput} />
      <TextFieldOutlined label="Chain ID" bind:value={chainIdInput} />
      <Button variant="filled" onclick={() => save()}>Save</Button>
    </section>
  </Card>

  <Card variant="filled">
    <section>
      <h2>Approvals</h2>
      <ListItem headline="Remember signing approvals for the session">
        {#snippet trailing()}
          <Switch
            checked={config?.sessionRememberApprovals ?? false}
            onchange={(e) => toggleRemember(e.currentTarget.checked)}
          />
        {/snippet}
      </ListItem>
    </section>
  </Card>

  <Card variant="filled">
    <section>
      <h2>Blocked wallet origins</h2>
      {#if config && config.blockedWalletOrigins.length > 0}
        {#each config.blockedWalletOrigins as origin (origin)}
          <ListItem headline={origin}>
            {#snippet trailing()}
              <Button variant="text" onclick={() => removeBlocked(origin)}>Remove</Button>
            {/snippet}
          </ListItem>
        {/each}
      {:else}
        <p class="empty">No blocked origins.</p>
      {/if}
      <div class="row">
        <TextFieldOutlined label="https://wallet.example" bind:value={newBlockedOrigin} />
        <Button variant="outlined" onclick={() => addBlocked()}>Block</Button>
      </div>
    </section>
  </Card>

  <Card variant="filled">
    <section>
      <h2>Permission audit log</h2>
      {#if audit.length > 0}
        {#each audit as entry (entry.at + entry.action + (entry.account ?? ""))}
          <ListItem
            headline="{entry.action} — {entry.dappOrigin}"
            supporting="{entry.walletOrigin ?? ''} {entry.account ?? ''} {new Date(entry.at).toLocaleString()}"
          />
        {/each}
      {:else}
        <p class="empty">No permission changes yet.</p>
      {/if}
    </section>
  </Card>

  <Divider />
</main>

<style>
  main {
    max-width: 640px;
    margin: 2rem auto;
    padding: 0 1rem;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  h1 {
    font-size: 1.5rem;
    margin: 0;
  }
  h2 {
    font-size: 1rem;
    margin: 0 0 8px;
  }
  section {
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .row {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  .error {
    color: var(--m3-scheme-error, #b3261e);
  }
  .saved {
    color: var(--m3-scheme-primary, #0b57d0);
  }
  .empty {
    opacity: 0.6;
    font-size: 0.85rem;
  }
</style>
