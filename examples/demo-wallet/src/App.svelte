<script lang="ts">
  import { onMount } from "svelte";
  import { Wallet } from "ethers";
  import { registerWallet } from "@gkgo/wallet-sdk";
  import type { WalletRequest } from "@gkgo/wallet-sdk";

  // Demo wallet: one deterministic key. NEVER do this in a real wallet.
  const demoWallet = Wallet.createRandom();

  let status = $state<"connecting" | "registered" | "failed">("connecting");
  let walletId = $state("");
  let log = $state<string[]>([]);

  async function handle(req: WalletRequest): Promise<unknown> {
    log = [...log, `${req.kind} (${req.id})`];
    switch (req.kind) {
      case "getAccounts":
        return [demoWallet.address];
      case "signMessage":
        return demoWallet.signMessage(req.message);
      case "signTypedData":
        return demoWallet.signTypedData(
          req.typedData.domain,
          req.typedData.types,
          req.typedData.message,
        );
      case "custom":
        throw new Error(`unsupported custom method: ${req.method}`);
      default:
        throw new Error(`unsupported: ${req.kind}`);
    }
  }

  onMount(() => {
    registerWallet({ name: "Demo Svelte Wallet", handler: handle })
      .then(({ walletId: id }) => {
        walletId = id;
        status = "registered";
      })
      .catch((err: unknown) => {
        status = "failed";
        log = [...log, err instanceof Error ? err.message : String(err)];
      });
  });
</script>

<main>
  <h1>Wallitify Demo Wallet</h1>
  <p>Status: <strong>{status}</strong>{#if walletId} — {walletId}{/if}</p>
  <p>Address: <code>{demoWallet.address}</code></p>
  <h2>Request log</h2>
  <ul>
    {#each log as entry (entry)}
      <li>{entry}</li>
    {/each}
  </ul>
</main>
