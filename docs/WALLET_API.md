# Wallitify Wallet API (apiVersion 1)

This is the public contract a **web wallet** (web app or userscript)
implements to register with the Wallitify extension. It is versioned; the
in-page stub exposes `window.wallitify.apiVersion === 1`.

## Registration

```ts
interface WalletManifest {
  name: string;              // required, 1..64 chars, display name
  icon?: string;             // https: or data: icon URL
  url?: string;              // informational homepage
  capabilities?: {           // optional flags; UI badges only, never enforcement
    smartAccounts?: boolean; // accounts are ERC-4337 smart accounts
    executionPermissions?: boolean; // accepts executionPermission messages
  };
}

interface WalletSession {
  port: MessagePort;                       // you listen here for WalletRequests
  ack: Promise<{ walletId: string }>;      // resolves once extension acks
  close(): void;                           // tear down registration
}

window.wallitify.register(meta: WalletManifest): WalletSession
```

- Your wallet's **origin is observed by the extension from the registering
  frame** — the manifest `url` is informational and cannot spoof identity.
- The extension shows your `name` and `icon` alongside your **origin** in all
  approval prompts.
- Registration is per-frame. If your page reloads, register again.

## Requests you receive

After `ack` resolves, the extension sends `WalletRequest`s on
`session.port`. Every request has a unique string `id`. You MUST respond on
the same port with `{ id, result }` or `{ id, error }`.

| `kind`            | Fields                            | Expected `result`               |
| ----------------- | --------------------------------- | ------------------------------- |
| `getAccounts`     | —                                 | `string[]` of `0x…` addresses   |
| `signMessage`     | `address`, `message` (UTF-8)      | `0x…` signature (personal_sign) |
| `signTypedData`   | `address`, `typedData` (EIP-712)  | `0x…` signature                 |
| `sendTransaction` | `address`, `tx` (EIP-1559/legacy) | `0x…` tx hash                   |
| `switchChain`     | `chainId` (number)                | `null`                          |
| `custom`          | `method`, `params?`               | method-specific                 |

Respond within 5 minutes (the approval clock pauses while your own UI is
open; the timeout is the outer bound). Unhandled kinds should return error
`4200` (Unsupported Method).

## Errors

Use standard codes: `4001` user rejected, `4100` unauthorized, `4200`
unsupported method, `-32602` invalid params, `-32603` internal. Shape:
`{ id, error: { code, message, data? } }`.

## Events the extension sends you

If the extension handed you a reverse port at ack time, it delivers:

| `type`              | Meaning                                                    |
| ------------------- | ---------------------------------------------------------- |
| `permissionRevoked` | `{ dappOrigin, accounts }` — a dapp's grants were revoked  |
| `chainChanged`      | `{ chainId }` — the merged provider's active chain changed |
| `disconnect`        | Extension is tearing your session down                     |

## Execution permissions (ERC-7715)

Opt in with `capabilities.executionPermissions: true`. The `executionPermission` request
includes `method`, `params`, `address`, `chainId`, and the browser-observed `dappOrigin`.
The flag enables routing, not authorization. The wallet verifies the deployment and
prompts before granting or revoking. Connect one account for discovery, listing, and
revocation; a grant request can select a connected account via `from`. A wallet can use
`nativeGrantProvider` and `nativeManagerBackend` from contract-api with its own UI and
origin-scoped storage. Disconnecting a dApp does not revoke on-chain grants.

## Smart accounts (ERC-4337)

Wallets backed by smart accounts register identically — set
`capabilities.smartAccounts: true` so the approval UI can badge them and
warn about counterfactual deployment. Build the handler with
[@mythdao/wallet-adapters](../packages/adapters):

```ts
import { signerAdapter, smartWalletAdapter } from "@mythdao/wallet-adapters";

const handler = smartWalletAdapter({
  owner: signerAdapter({ accounts: [fromEthersWallet(key)] }),
  account: { address, factory: { address: factoryAddr, factoryData } },
  chainId: 1,
  rpc: new JsonRpcProvider(globalRpcUrl),
  bundler: { url: bundlerUrl },
  paymaster: { url: paymasterUrl }, // optional (ERC-7677)
});
```

Chains need a bundler configured in the extension's options page
(per-chain bundler + optional paymaster URL).

## Using the SDK (recommended)

```ts
import { registerWallet, getSigner, getProvider } from "@mythdao/wallet-sdk";

const { session, walletId } = await registerWallet({
  name: "My Wallet",
  icon: "https://mywallet.example/icon.png",
  handler: async (req) => {
    /* see table above */
  },
});

// Optional ethers adapters for YOUR side (custody stays with you):
import { requestOverPort } from "@mythdao/wallet-sdk";
const request = requestOverPort(session.port);
const signer = getSigner(request, "0xYourAddress"); // ethers.Signer
```

The SDK validates every inbound request against the versioned zod schema
before your handler runs, and serializes errors with correct codes.

## Userscripts (no build step)

See `examples/userscript-wallet/wallitify-demo-wallet.user.js` — the raw API
needs no SDK and no dependencies. Poll for `window.wallitify` at
`document-start`, register, and listen on `session.port`.
