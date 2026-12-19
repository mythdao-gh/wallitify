# Wallitify

Web wallets register themselves with a browser extension; the extension
injects **one merged EIP-1193 wallet** per page — the union of every active
web wallet's accounts — with permission checks throughout. The page only ever
sees a minimal stub; all communication crosses `MessagePort`s and extension
`Port`s.

See [`PLAN.md`](./PLAN.md) for the architecture and phases,
[`docs/WALLET_API.md`](./docs/WALLET_API.md) for the wallet-facing API, and
[`docs/SECURITY.md`](./docs/SECURITY.md) for the threat model.

## Layout

| Path                         | What                                                                                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/protocol`          | Versioned zod schemas for the wallet + dapp wire protocols                                                                                                           |
| `packages/stub`              | Dependency-free in-page stub (registration API + provider shell), ~4KB                                                                                               |
| `packages/sdk`               | Wallet-side SDK: `registerWallet`, session dispatch, `ethers` adapters                                                                                               |
| `packages/adapters`          | Translation layers: `signerAdapter` (EOA→wallet) and `smartWalletAdapter` (ERC-4337 smart account→wallet), plus UserOp packing/hashing and bundler/paymaster clients |
| `extension`                  | MV3 extension: background core (registry/permissions/aggregator/RPC), Svelte + m3-svelte UI                                                                          |
| `examples/demo-wallet`       | Svelte web wallet using the SDK (ethers key under the hood)                                                                                                          |
| `examples/userscript-wallet` | Dependency-free userscript on the raw `window.wallitify` API                                                                                                         |
| `examples/demo-dapp`         | Framework-free dapp consuming `window.ethereum`                                                                                                                      |

## Develop

```sh
pnpm install
pnpm -r test           # unit tests (protocol, stub, background, sdk)
pnpm -r typecheck      # tsc + svelte-check
pnpm --filter @mythdao/extension build      # build extension into extension/dist
pnpm --filter @mythdao/extension test:e2e   # Playwright: real Chromium + built extension
```

Load `extension/dist` as an unpacked extension (chrome://extensions →
Developer mode → Load unpacked), then open `examples/demo-wallet` (dev server)
and `examples/demo-dapp` to see the merged provider in action.

## Configure

Options page → **Global RPC URL**: the endpoint used for read-only chain
access (balances, gas estimation, `eth_call`, …) and for the SDK's
`globalRpcProvider`. Fallbacks are tried in order on failure.

Smart accounts (ERC-4337) use a per-chain **bundler** (and optional
**paymaster**) configured under Options → Smart wallet bundlers. Wallets
declare `capabilities.smartAccounts: true` so approval prompts badge them.

## Web toolchain (vendored)

The extension's vite/svelte stack lives in `node_modules/.toolchain-v8/node_modules`
(vite 8.3.5, @sveltejs/vite-plugin-svelte 7.3.1 + transitive deps, staged from the
registry). The sibling panels (`sc`, `refuje`, `sphinc-wallet/web`,
`autolift/web`, `deploy-kit`) symlink their vite and svelte-plugin entries into
this one tree, so a single swap upgrades the whole workspace. All of
`node_modules` is vendored by copy — a real `pnpm install` replaces it.
