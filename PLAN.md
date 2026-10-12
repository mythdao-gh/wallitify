# Wallitify — Plan

A system where **web wallets register themselves with a browser extension**, and the extension injects **one merged wallet** into every page. All accounts from all active web wallets are collected and presented as a single EIP-1193 wallet. Permissions are checked at every hop. The page only ever contains a **minimal stub**; all real communication crosses `MessagePort`s (page side) and extension `Port`s (extension side). Web wallets can vend `ethers` `Provider`s/`Signer`s, but speak a small documented wire API so _any_ provider — including independently installed userscripts — can participate.

## Goals

1. Web wallets (web apps, or userscripts) register with the extension via a public, documented in-page API.
2. The extension injects a single aggregated wallet per page, exposing the union of all permitted accounts.
3. A minimal in-page stub is the only injected code; everything else lives behind `MessagePort` / `chrome.runtime.Port` boundaries.
4. Permission checks (origin-scoped) at every boundary: registration, account disclosure, per-method, per-request signing.
5. `ethers`-first ergonomics for wallet authors (helper to adapt any handler into an `ethers.Signer`/`Provider`), without requiring `ethers` on the wire.
6. A global RPC URL, configurable in extension config, used for read-only chain access and `ethers.JsonRpcProvider` construction.
7. Extension UI built with **Svelte** + **`m3-svelte`** (Material 3).

## Non-goals (v1)

- Multi-chain beyond EVM networks.
- Hardware wallet bridging inside the extension (a hardware wallet can be its own "web wallet").
- Mobile browsers.

---

## Architecture

```text
┌────────────── Web wallet tab ──────────────┐   ┌────────────── Dapp tab ──────────────┐
│  wallet SDK  ──MessagePort──►  stub        │   │  dapp ──► injected provider (stub)   │
│  (registers, answers calls)      │         │   │            │                         │
│                                  ▼ window.postMessage(port transfer)                  │
│                              content script ──chrome.runtime.Port──►                  │
└──────────────────────────────────┼─────────┴───────────────────────┼──────────────────┘
                                   ▼                                  ▼
                        ┌───────────────────────────────────────────────────────┐
                        │            Background service worker                  │
                        │  • wallet registry (origin, manifest, live ports)     │
                        │  • permission store (per origin × per wallet origin)  │
                        │  • account aggregator / router                        │
                        │  • RPC client (global RPC URL)                        │
                        │  • approval UI spawning (popup windows)               │
                        └───────────────────────────────────────────────────────┘
```

### Components

1. **In-page stub** (`stub.js`, injected at `document_start`, `world: MAIN`):
   - Tiny, dependency-free, auditable (< ~200 lines).
   - Defines the public registration API (`window.wallitify.register(manifest, portFactory)` — see API below).
   - Installs the single injected provider object (EIP-1193 `request`/`on`/`removeListener`) that dapps see.
   - Owns exactly two `MessageChannel`s per wallet connection and one per dapp session; transfers one end of each to the content script via `window.postMessage` with port transfer. **Never executes wallet logic itself.**

2. **Content script** (`content.js`, `world: ISOLATED`):
   - Dumb bridge: receives transferred `MessagePort`s from the stub, re-exposes them over a `chrome.runtime.Port` to the background.
   - Chrome supports transferring `MessagePort`s through extension messaging; where a browser does not, the content script falls back to message-level relay over the runtime `Port` (same semantics, more copies). The wire protocol is identical either way.
   - Performs no business logic; it exists so the page never touches extension APIs directly.

3. **Background service worker** (`background.ts`):
   - **Registry**: live table of registered wallets (id, origin, manifest, ports, capabilities, connected/disconnected). Wallets disconnecting (tab closed, port `onDisconnect`) are removed and dapps are notified via `accountsChanged` where applicable.
   - **Permission store**: `storage.local`-backed map keyed `(dappOrigin, walletOrigin, account) → {methods[], approvedAt}` plus per-dapp "allowed wallets" list. All mutations audited.
   - **Aggregator/router**: builds the merged account list; routes each dapp request to the owning wallet by address; answers read-only methods (`eth_chainId`, `eth_call`, `eth_estimateGas`, `eth_getBalance`, …) itself through the global RPC client when no wallet claims them.
   - **Approval flow**: opens a focused popup window (Svelte UI) for permission prompts; resolves the pending request on user decision.

4. **Wallet-side SDK** (`@wallitify/sdk`, published library):
   - `registerWallet({ name, icon, handler })` → talks to the stub, returns a session.
   - `handler` implements the documented request protocol (below).
   - `ethers` adapters: `toEip1193(session)`, `getSigner(session, address)` → `ethers.Signer`, `getProvider(session)` → `ethers.BrowserProvider` over the session port. Wallets keep full custody; `ethers` is a _client-side convenience only_.
   - Tiny and dependency-light so userscripts can inline it.

5. **Extension UI** (`ui/`, Svelte + `m3-svelte` + Vite):
   - **Popup**: merged wallet view — all accounts grouped by wallet, balances via global RPC, per-site permission manager.
   - **Options page**: global RPC URL, chain list, wallet allow/deny lists, per-origin permission audit log, export/import config.
   - **Approval window**: connect / sign / transaction prompts (origin, wallet, account, decoded calldata when possible).
   - Material 3 components throughout: `Card`, `List`, `Switch`, `Dialog`, `Snackbar`, `Button` from `m3-svelte`.

---

## Public wallet-registration API (documented, stable)

This is the contract any provider — web app or userscript — implements. It is deliberately transport-agnostic at the edges and `MessagePort`-based in the middle.

```ts
// In page context, provided by the stub:
interface WallitifyRegistration {
  /** Human-facing metadata. */
  name: string;
  /** HTTPS or data: icon URL. */
  icon?: string;
  /** Wallet's own origin is captured from the registering frame; spoof-proof. */
  /** Request handler. Receives validated JSON-RPC-ish requests. */
  handle(req: WalletRequest): Promise<unknown>;
}

declare global {
  interface Window {
    wallitify?: {
      register(meta: WallitifyRegistration): WalletSession;
      readonly apiVersion: 1;
    };
  }
}
```

**Registration handshake (stub-mediated):**

1. Wallet calls `window.wallitify.register(meta)`.
2. Stub creates `new MessageChannel()`, keeps `port1`, transfers `port2` to the content script alongside `{type:"register", meta}`.
3. Background records the wallet, keys it by the **frame origin the stub observed**, and opens the reverse direction by transferring a port back for events (`disconnect`, permission revocation).
4. `register` returns a `WalletSession` whose port the SDK wraps; wallet now receives `WalletRequest`s.

**`WalletRequest`** (the documented wire shape):

```ts
type WalletRequest =
  | { id: string; kind: "getAccounts" } // → Address[]
  | { id: string; kind: "signMessage"; address: string; message: string } // personal_sign
  | { id: string; kind: "signTypedData"; address: string; typedData: unknown }
  | {
      id: string;
      kind: "sendTransaction";
      address: string;
      tx: TransactionLike;
    }
  | { id: string; kind: "switchChain"; chainId: number }
  | { id: string; kind: "custom"; method: string; params?: unknown }; // escape hatch
```

Errors are `{ id, error: { code, message } }` with EIP-1193 / EIP-1474 codes. Timeouts enforced by the background (default 5 min, approval windows pause the clock).

**Merging rule:** the injected provider answers `eth_accounts` / `eth_requestAccounts` with the _union_ of accounts from all wallets that the dapp origin has permission to see. Account→wallet mapping is maintained by the background; signing/tx requests are routed to the wallet that owns the `from` address. If two wallets expose the same address, the dapp-level "preferred wallet" setting (popup) breaks the tie; default is most-recently-approved.

---

## Permission model

| Check                  | Where                    | What                                                                                                                              |
| ---------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Registration           | background               | Wallet origin recorded from the actual port's frame; manifest `name`/`icon` displayed with origin badge in UI.                    |
| Dapp connect           | background + approval UI | `eth_requestAccounts` → approval window listing wallets/accounts; user selects subset.                                            |
| Per-account disclosure | background               | Account only included in merged list if `(dappOrigin, walletOrigin, account)` approved.                                           |
| Per-method             | background               | Read methods pass through; signing methods require prior connect + show approval each time (configurable "remember for session"). |
| Per-transaction        | approval UI              | Full decoded prompt (to, value, data, gas via global RPC estimate).                                                               |
| Revocation             | popup/options            | Any `(dapp, wallet, account)` grant revocable; revocation emits `accountsChanged` to the dapp.                                    |

All prompts display **both origins** (dapp origin and wallet origin) plus the account. The stub and content script perform no permission logic — enforcement lives only in the background, so a compromised page cannot bypass it.

---

## Config

```jsonc
// extension config (options page; stored in chrome.storage.sync)
{
  "rpcUrl": "https://eth.llamarpc.com", // global RPC URL — used for reads, gas, balances
  "fallbackRpcUrls": [], // tried in order on failure
  "chainId": 1,
  "sessionRememberApprovals": false,
  "blockedWalletOrigins": [],
  "perDapp": {
    "https://app.uniswap.org": {
      "preferredWallets": ["https://mywallet.example"],
    },
  },
}
```

The `ethers` adapters in the SDK and the extension's read-path both honor `rpcUrl` via `ethers.JsonRpcProvider`. Per-chain overrides come in v2 (map of chainId → URL).

---

## Repo layout

```text
wallitify/
├── PLAN.md
├── packages/
│   ├── sdk/                  # @wallitify/sdk — registration + ethers adapters
│   │   └── src/{register.ts, session.ts, eip1193.ts, ethers.ts}
│   ├── protocol/             # @wallitify/protocol — shared zod schemas for WalletRequest/Response
│   └── stub/                 # @wallitify/stub — dependency-free in-page stub (built to a single IIFE)
├── extension/
│   ├── manifest.config.ts    # MV3, chrome + firefox targets
│   ├── src/background/       # registry, permissions, aggregator, rpc, approvals
│   ├── src/content/          # port bridge
│   └── src/ui/               # Svelte + m3-svelte: popup, options, approval window
├── examples/
│   ├── demo-wallet/          # Svelte web wallet using @wallitify/sdk (ethers under the hood)
│   ├── userscript-wallet/    # vanilla userscript registering via raw window.wallitify API
│   └── demo-dapp/            # minimal dapp consuming window.ethereum
└── docs/
    ├── WALLET_API.md         # the public registration + wire protocol (source of truth)
    └── SECURITY.md           # threat model and permission guarantees
```

Tooling: pnpm workspaces, Vite (+ `@crxjs/vite-plugin` or web-ext build), TypeScript, Vitest, Playwright (extension e2e), `ethers` v6.

---

## Phases

### Phase 1 — Protocol & stub foundation

- Define `WalletRequest`/response schemas in `packages/protocol` (zod, versioned).
- Write `packages/stub`: registration API, `MessageChannel` creation, port transfer to content script, injected EIP-1193 provider shell.
- Content script: port bridge to background `Port` (with relay fallback).
- Acceptance: a hand-rolled userscript can register and appear in the background registry (logged).

### Phase 2 — Background core

- Registry with lifecycle (disconnect on port close, tab close).
- Permission store + schema migration story.
- Aggregator: merged account list; router by `from` address.
- Global RPC client honoring config `rpcUrl`; read-method answers.
- Acceptance: unit tests for merge/tie-break/routing; two mock wallets merged into one `eth_accounts` result.

### Phase 3 — SDK + ethers adapters

- `registerWallet`, session wrapper, retries/timeouts.
- `ethers` adapters: `BrowserProvider`/`Signer` over the session port.
- `examples/demo-wallet` (Svelte) + `examples/userscript-wallet` (raw API, no deps).
- Acceptance: demo dapp connects, sees accounts from both wallets, `personal_sign` routed correctly.

### Phase 4 — Extension UI (Svelte + m3-svelte)

- Approval windows (connect, sign, tx) with dual-origin display.
- Popup: merged accounts, balances via RPC, per-site permissions.
- Options: global RPC URL, chain config, allow/deny lists, audit log.
- Acceptance: full connect→sign→revoke flows driven by Playwright.

### Phase 5 — Hardening, docs, e2e

- `docs/WALLET_API.md` finalized + versioned; `SECURITY.md` threat model.
- Port-relay fallback browser matrix (Chrome, Firefox, Safari-if-MV3-capable).
- e2e: extension + demo wallet + demo dapp, permission revocation mid-session.
- Packaging: store-ready MV3 bundle; SDK published to npm.

### Risks / open questions

- **Firefox MV3 port transfer**: verify `MessagePort` transfer through `runtime.sendMessage`; relay fallback may be mandatory. → Spike in Phase 1.
- **Stub trust**: stub must stay minimal and stable; version `apiVersion` and never silently upgrade semantics.
- **Same-address collisions across wallets**: tie-breaking UX needs care (popup setting, badge on the winning wallet).
- **Phishing**: approval UI must always render the _wallet origin_ next to its name, not just the self-declared name.
