<script lang="ts">
  /** Renders a GKE1 flow (template or resolved) for approval review. */
  import type { Flow } from "@gkgo/flow-encoding";
  import { formatFlow } from "./flow-display";

  interface Props {
    flow: Flow;
    me?: string;
    amounts?: Record<string, bigint>;
    smartAccount?: boolean;
  }
  const { flow, me, amounts, smartAccount = false }: Props = $props();
  const display = $derived(formatFlow(flow, { me, amounts }));
</script>

<div class="flow">
  {#if display.template}
    <p class="template-badge">Template — some values are not yet bound</p>
  {/if}
  {#each display.steps as step}
    <div class="step">
      <p class="step-head">
        <span class="step-index">{step.index + 1}</span>
        <span class="step-kind">{step.kind}</span>
        <span class="step-title mono">{step.title}</span>
      </p>
      {#each step.rows as row}
        <p class="field-row">
          <span class="field-label">{row.label}</span>
          <span class={row.mono ? "mono field-value" : "field-value"}>{row.value}</span>
        </p>
      {/each}
    </div>
  {/each}
  <p class="hash-label">Flow hash (canonical)</p>
  <p class="mono hash">{display.canonicalHash}</p>
  {#if smartAccount}
    <p class="smart-badge" title="ERC-1271">
      ⬡ Smart account — verified on-chain by the contract (ERC-1271), not ecrecover
    </p>
  {/if}
</div>

<style>
  .flow {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .template-badge {
    margin: 0;
    padding: 6px 10px;
    border-radius: 8px;
    background: rgba(255, 180, 0, 0.14);
    font-size: 12px;
  }
  .step {
    border: 1px solid rgba(128, 128, 128, 0.3);
    border-radius: 10px;
    padding: 8px 10px;
  }
  .step-head {
    display: flex;
    gap: 8px;
    align-items: baseline;
    margin: 0 0 4px;
  }
  .step-index {
    font-weight: 600;
  }
  .step-kind {
    font-size: 11px;
    opacity: 0.7;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .step-title {
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  .field-row {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    margin: 2px 0;
    font-size: 12px;
  }
  .field-label {
    opacity: 0.7;
    flex-shrink: 0;
  }
  .field-value {
    text-align: right;
    overflow-wrap: anywhere;
  }
  .mono {
    font-family: ui-monospace, monospace;
    font-size: 11px;
  }
  .hash-label {
    margin: 4px 0 0;
    font-size: 11px;
    opacity: 0.7;
  }
  .hash {
    margin: 0;
    font-size: 11px;
    overflow-wrap: anywhere;
  }
  .smart-badge {
    margin: 0;
    padding: 6px 10px;
    border-radius: 8px;
    background: rgba(80, 160, 255, 0.14);
    font-size: 12px;
  }
</style>
