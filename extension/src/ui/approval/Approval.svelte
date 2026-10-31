<script lang="ts">
  import { onMount } from "svelte";
  import { Button, Card, Checkbox, Divider, ListItem } from "m3-svelte";
  import type { UiResponse } from "../../background/ui-messages.js";
  import type { ApprovalRequest, ApprovalAccountOption } from "../../background/approvals.js";
  import { formatPersonalSign, formatTypedData } from "./signing-display.js";
  import { isInflatedFlowEnvelope, formatInflatedEnvelope } from "./flow-display.js";

  let approvalId = $state<string | null>(null);
  let req = $state<ApprovalRequest | null>(null);
  let selected = $state<Set<string>>(new Set());
  let done = $state(false);
  let missing = $state(false);

  function send(msg: Record<string, unknown>): Promise<UiResponse> {
    return chrome.runtime.sendMessage(msg) as Promise<UiResponse>;
  }

  async function decide(approved: boolean, selectedAccounts?: ApprovalAccountOption[]): Promise<void> {
    if (!approvalId) return;
    await send({
      kind: "resolveApproval",
      id: approvalId,
      decision: approved
        ? selectedAccounts
          ? { approved: true, selectedAccounts }
          : { approved: true }
        : { approved: false },
    });
    done = true;
    // Close the popup window after a beat so the user sees the outcome.
    setTimeout(() => window.close(), 350);
  }

  function toggle(option: ApprovalAccountOption, checked: boolean): void {
    const next = new Set(selected);
    const key = `${option.walletOrigin}|${option.address}`;
    if (checked) next.add(key);
    else next.delete(key);
    selected = next;
  }

  function approveConnect(): void {
    if (!req?.accounts) return;
    const chosen = req.accounts.filter((o) => selected.has(`${o.walletOrigin}|${o.address}`));
    if (chosen.length === 0) return;
    void decide(true, chosen);
  }

  onMount(() => {
    void (async () => {
      const id = new URLSearchParams(window.location.search).get("id");
      approvalId = id;
      if (!id) {
        missing = true;
        return;
      }
      const res = await send({ kind: "getApproval", id });
      if (res.ok && res.approval) {
        req = res.approval.req;
        if (req.accounts) {
          selected = new Set(req.accounts.map((a) => `${a.walletOrigin}|${a.address}`));
        }
      } else {
        missing = true;
      }
    })();
  });

  const payloadText = $derived(
    req?.payload !== undefined ? JSON.stringify(req.payload, null, 2) : null,
  );

  // Human-reviewable signing displays (typed data / personal_sign).
  const typedDisplay = $derived(
    req?.kind === "signTypedData" && req.payload
      ? formatTypedData(req.payload as Parameters<typeof formatTypedData>[0])
      : null,
  );
  // GKE1-I must-know path: an InflatedFlow envelope renders as a flow review.
  const inflatedDisplay = $derived(
    req?.kind === "signTypedData" && req.payload && isInflatedFlowEnvelope(req.payload as never)
      ? formatInflatedEnvelope(req.payload as never)
      : null,
  );
  const messageDisplay = $derived(
    req?.kind === "signMessage" && req.payload
      ? formatPersonalSign(
          (req.payload as { message?: string }).message ?? "",
        )
      : null,
  );
</script>

<main>
  {#if done}
    <p class="done">Done — you can close this window.</p>
  {:else if missing}
    <p class="error">This approval has expired or already been answered.</p>
  {:else if req}
    <Card variant="elevated">
      <section>
        <h1 class="title">
          {#if req.kind === "connect"}Connection request
          {:else if req.kind === "signMessage"}Sign message
          {:else if req.kind === "signTypedData"}Sign typed data
          {:else if req.kind === "sendTransaction"}Send transaction
          {:else if req.kind === "mintSignature"}Mint signature
          {:else if req.kind === "passkeyAssertion"}Passkey ceremony
          {:else}Switch chain{/if}
        </h1>

        <p class="origin-label">Requested by</p>
        <p class="origin">{req.dappOrigin}</p>

        {#if req.walletName || req.walletOrigin}
          <p class="origin-label">Using wallet</p>
          <p class="origin">{req.walletName} <span class="dim">({req.walletOrigin})</span></p>
          {#if req.smartAccount}
            <p class="smart-badge" title="ERC-4337 smart account">
              ⬡ Smart account — deployed on first transaction if needed
            </p>
          {/if}
        {/if}

        {#if req.account}
          <p class="origin-label">Account</p>
          <p class="origin mono">{req.account}</p>
        {/if}

        {#if req.kind === "connect" && req.accounts}
          <Divider />
          <p class="origin-label">Share these accounts</p>
          {#each req.accounts as option (option.walletOrigin + option.address)}
            <ListItem
              headline={option.address}
              supporting={option.walletName}
              label
            >
              {#snippet leading()}
                <Checkbox>
                  <input
                    type="checkbox"
                    checked={selected.has(`${option.walletOrigin}|${option.address}`)}
                    onchange={(e) => toggle(option, e.currentTarget.checked)}
                  />
                </Checkbox>
              {/snippet}
            </ListItem>
          {/each}
        {/if}

        {#if req.kind === "switchChain"}
          <p class="origin-label">New chain</p>
          <p class="origin">Chain ID {req.chainId}</p>
        {/if}

        {#if req.kind === "mintSignature"}
          <p class="origin-label">Signature scheme</p>
          <p class="origin mono">{(req.payload as { scheme?: string })?.scheme}</p>
          <p class="origin-label">Digest</p>
          <p class="origin mono">{(req.payload as { digest?: string })?.digest}</p>
        {/if}

        {#if req.kind === "passkeyAssertion"}
          {@const p = (req.payload ?? {}) as { rpId?: string; mode?: string; challenge?: string }}
          <p class="origin-label">Relying party</p>
          <p class="origin mono">{p.rpId}</p>
          <p class="origin-label">Mode</p>
          <p class="origin">{p.mode === "create" ? "Create a new passkey" : "Sign with an existing passkey"}</p>
          <p class="origin-label">Challenge</p>
          <p class="origin mono">{p.challenge}</p>
        {/if}

        {#if req.kind === "signTypedData" && typedDisplay}
          <Divider />
          <p class="origin-label">Typed data (EIP-712)</p>
          {#each typedDisplay.domain as row}
            <p class="field-row">
              <span class="field-label">{row.label}</span>
              <span class={row.mono ? "mono field-value" : "field-value"}>{row.value}</span>
            </p>
          {/each}
          <p class="origin-label" style="margin-top: 8px">{typedDisplay.primaryType}</p>
          {#each typedDisplay.fields as row}
            <p class="field-row">
              <span class="field-label">{row.label}</span>
              <span class={row.mono ? "mono field-value" : "field-value"}>{row.value}</span>
            </p>
          {/each}
          <p class="origin-label" style="margin-top: 8px">Digest (signed)</p>
          <p class="origin mono digest">{typedDisplay.digest}</p>
          {#if req.smartAccount}
            <p class="smart-badge" title="ERC-1271">
              ⬡ Smart account — verified on-chain by the contract (ERC-1271), not ecrecover
            </p>
          {/if}
          <details class="raw"><summary>Raw JSON</summary><pre class="payload">{payloadText}</pre></details>
        {:else if req.kind === "signMessage" && messageDisplay}
          <Divider />
          <p class="origin-label">Message{messageDisplay.kind === "hex" ? " (hex — not printable text)" : ""}</p>
          <pre class="payload">{messageDisplay.body}</pre>
          <p class="origin-label">Digest (EIP-191, signed)</p>
          <p class="origin mono">{messageDisplay.digest}</p>
          {#if req.smartAccount}
            <p class="smart-badge" title="ERC-1271">
              ⬡ Smart account — verified on-chain by the contract (ERC-1271), not ecrecover
            </p>
          {/if}
        {:else if payloadText}
          <Divider />
          <pre class="payload">{payloadText}</pre>
        {/if}

        <div class="actions">
          <Button variant="text" onclick={() => decide(false)}>Reject</Button>
          {#if req.kind === "connect"}
            <Button variant="filled" onclick={() => approveConnect()}>Connect</Button>
          {:else}
            <Button variant="filled" onclick={() => decide(true)}>Approve</Button>
          {/if}
        </div>
      </section>
    </Card>
  {:else}
    <p class="loading">Loading…</p>
  {/if}
</main>

<style>
  main {
    padding: 16px;
  }
  section {
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .title {
    font-size: 1.1rem;
    margin: 0 0 4px;
  }
  .origin-label {
    font-size: 0.75rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    opacity: 0.6;
    margin: 8px 0 0;
  }
  .origin {
    margin: 0;
    font-weight: 600;
    word-break: break-all;
  }
  .field-row {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    margin: 2px 0;
    font-size: 0.85rem;
  }
  .field-label {
    opacity: 0.65;
    flex-shrink: 0;
  }
  .field-value {
    text-align: right;
    word-break: break-all;
  }
  .digest {
    font-size: 0.75rem;
    word-break: break-all;
  }
  details.raw summary {
    cursor: pointer;
    font-size: 0.8rem;
    opacity: 0.65;
    margin-top: 8px;
  }
  .smart-badge {
    display: inline-block;
    margin-top: 4px;
    padding: 2px 8px;
    font-size: 0.75rem;
    border-radius: 999px;
    background: var(--m3-scheme-tertiary-container, #ffd8e4);
    color: var(--m3-scheme-on-tertiary-container, #31111d);
  }
  .dim {
    opacity: 0.65;
    font-weight: 400;
  }
  .mono {
    font-family: monospace;
    font-size: 0.85rem;
  }
  .payload {
    background: var(--m3-scheme-surface-container, #f3edf7);
    padding: 8px;
    font-size: 0.75rem;
    max-height: 180px;
    overflow: auto;
    border-radius: 8px;
    margin: 0;
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 12px;
  }
  .error {
    color: var(--m3-scheme-error, #b3261e);
  }
  .done,
  .loading {
    padding: 16px;
    text-align: center;
  }
</style>
