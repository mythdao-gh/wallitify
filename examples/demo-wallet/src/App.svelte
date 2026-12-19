<script lang="ts">
  import { onMount } from "svelte";
  import { Wallet } from "ethers";
  import { registerWallet } from "@mythdao/wallet-sdk";
  import { signerAdapter, fromEthersWallet } from "@mythdao/wallet-sdk";

  // Demo wallet: one random key. NEVER do this in a real wallet.
  const demoWallet = Wallet.createRandom();

  // The handler is now the shared signer->wallet translation layer.
  const handler = signerAdapter({ accounts: [fromEthersWallet(demoWallet)], chainId: 1 });

  let status = $state<"connecting" | "registered" | "failed">("connecting");
  let walletId = $state("");
  let log = $state<string[]>([]);

  onMount(() => {
    log = [...log, "handler: signerAdapter (from @mythdao/wallet-adapters)"];
    registerWallet({ name: "Demo Svelte Wallet", handler })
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
