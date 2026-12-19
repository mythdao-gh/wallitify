# Wallitify — Smart Wallet Support Plan (ERC-4337)

Goal: web wallets can expose **smart accounts** through Wallitify. The
translation from a Wallitify `WalletRequest` to ERC-4337 data structures
(`PackedUserOperation`, bundler/paymaster RPC) lives in a **new standalone
package, `@mythdao/wallet-adapters`**, alongside the existing signer→wallet
adapter that moves out of `@mythdao/sdk`. All publishable packages migrate from
`@wallitify/*` to the **`@mythdao/*` scope**.

---

## 1. Research findings (normative references)

### 1.1 Core data structure — `PackedUserOperation` (EntryPoint v0.7+)

```solidity
struct PackedUserOperation {
    address sender;             // smart account address (counterfactual ok)
    uint256 nonce;              // uint192(key) || uint64(sequence)
    bytes    initCode;          // factory(20) || factoryCalldata; empty once deployed
    bytes    callData;          // account.execute(to, value, data)
    bytes32  accountGasLimits;  // uint128(verificationGasLimit) || uint128(callGasLimit)
    uint256  preVerificationGas;
    bytes32  gasFees;           // uint128(maxPriorityFeePerGas) || uint128(maxFeePerGas)
    bytes    paymasterAndData;  // paymaster(20) || verificationGas(16) || postOpGas(16) || data
    bytes    signature;         // over userOpHash = keccak(entryPoint, chainId, all fields)
}
```

Notes that matter for us:

- `initCode` empty ⇒ account must already be deployed; otherwise the first op
  deploys it (counterfactual sender via the factory).
- **EIP-7702 hook (v0.8):** `initCode = 0x7702 || optionalPayload` and
  `sender.code` begins `0xef0100 || delegate` — lets an EOA act as a smart
  account without a permanent deployment.
- `paymasterAndData` optionally appends `paymasterSignature || len(2) || 0x22e325a297439656`.

### 1.2 EntryPoint versions & canonical addresses

| Version | Address                                      | Notes                                                                            |
| ------- | -------------------------------------------- | -------------------------------------------------------------------------------- |
| v0.6    | `0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789` | legacy unpacked `UserOperation`; skip                                            |
| v0.7    | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` | first packed version                                                             |
| v0.8    | `0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108` | current; EIP-7702 initCode hook; broad chain coverage via deterministic deployer |

**Decision: target v0.8 only.** One struct, one hash domain, one address;
bundlers that lag can be added later behind the same interface. (v0.9 is
rumored; we design so `entryPoint` is config, not a constant.)

### 1.3 Bundler JSON-RPC (EIP-7769)

| Method                                             | Use                                                                                              |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `eth_sendUserOperation(userOp, entryPoint)`        | submit; returns `userOpHash`                                                                     |
| `eth_estimateUserOperationGas(userOp, entryPoint)` | fills `preVerificationGas`, `verificationGasLimit`, `callGasLimit`, (paymaster gas when stubbed) |
| `eth_getUserOperationByHash(hash)`                 | poll after send                                                                                  |
| `eth_getUserOperationReceipt(hash)`                | final receipt incl. on-chain tx hash                                                             |
| `eth_supportedEntryPoints()`                       | sanity-check a bundler at config time                                                            |

### 1.4 Paymaster JSON-RPC (ERC-7677)

| Method                                                          | Use                            |
| --------------------------------------------------------------- | ------------------------------ |
| `pm_getPaymasterStubData(userOp, entryPoint, chainId, context)` | stub values for gas estimation |
| `pm_getPaymasterData(userOp, entryPoint, chainId, context)`     | real values for the signed op  |

Optional per wallet config; when absent the account pays its own gas
(`paymasterAndData` empty).

### 1.5 Signing model

- The smart account has an **owner signer** (an EOA in our world). The op is
  signed over `userOpHash` (EIP-712 domain = EntryPoint + chainId in v0.8).
- `personal_sign` / `eth_signTypedData` for a smart account validate on-chain
  via **ERC-1271 `isValidSignature`** on the account, not ecrecover — the
  adapter returns the owner's raw signature and dapps validate against the
  account contract (same as Safe/Kernel behavior).
- ethers v6 has **no** ERC-4337 support (ethers-io/ethers.js#3956) — the
  adapter must pack/hash UserOps itself (plain `ethers` ABI/hash utils are
  enough; no viem dependency).

### 1.6 Adjacent standards (awareness, not v1 scope)

- **ERC-7579** modular accounts: `execute`/module interface; our `callData`
  builder targets the minimal `execute(address,uint256,bytes)` which 7579
  accounts implement.
- **EIP-5792** `wallet_sendCalls`/`wallet_getCapabilities`: the dapp-facing
  batching API; natural future extension once 4337 plumbing exists (one op =
  one batch).

---

## 2. The translation-layer seam

Wallitify's wallet boundary is the **`WalletHandler`**:

```ts
type WalletHandler = (req: WalletRequest) => Promise<unknown>;
```

A _translation layer_ is a function `outer(inner) => handler` — it wraps an
inner handler and answers requests by transforming calls. This makes layers
compose:

```
smartWalletAdapter( signerAdapter(privateKey) )  =>  WalletHandler   // EOA-owned smart account
signerAdapter(privateKey)                         =>  WalletHandler   // plain EOA
customCustodyBackend()                            =>  WalletHandler   // anything else
```

The demo wallet today inlines exactly the `signerAdapter` pattern; it moves
into the package and becomes reusable.

---

## 3. Package reorganization — `@gkgo` scope

### 3.1 Rename map

| Old                    | New                               | Published?                                  |
| ---------------------- | --------------------------------- | ------------------------------------------- |
| `@wallitify/protocol`  | `@mythdao/wallet-protocol`           | yes                                         |
| `@wallitify/stub`      | `@mythdao/wallet-stub`               | yes                                         |
| `@wallitify/sdk`       | `@mythdao/wallet-sdk`                | yes                                         |
| —                      | **`@mythdao/wallet-adapters`** (new) | yes                                         |
| `@wallitify/extension` | `@mythdao/extension`                 | no (`private: true`; an app, not a library) |
| `@wallitify/example-*` | `@mythdao/example-*`                 | no                                          |

Why the `wallet-` prefix inside `@gkgo`: the scope is shared across projects,
so package names stay self-describing.

### 3.2 New package: `@mythdao/wallet-adapters`

Pure TypeScript, depends only on `ethers` + `@mythdao/wallet-protocol`. Exports:

```ts
// signer → wallet (MOVED from sdk/ethers.ts logic, generalized)
signerAdapter(opts: {
  accounts: { address: string; signMessage; signTypedData; signTransaction? }[];
  rpc: JsonRpcProvider;                    // for sendTransaction broadcast
}): WalletHandler;

// smart wallet → wallet (NEW: ERC-4337)
smartWalletAdapter(opts: SmartWalletOptions): WalletHandler;

interface SmartWalletOptions {
  owner: WalletHandler;                    // inner layer that signs userOpHash
  account: {
    address: string;                       // counterfactual ok
    factory?: { address: string; initCodeFor(owner: string): string };
    /** encode callData for a single call, default ERC-7579 execute() */
    encodeCall?(to: string, value: bigint, data: string): string;
  };
  entryPoint: string;                      // default v0.8 canonical
  bundlerUrl: string;                      // per-chain
  paymaster?: { url: string; context?: Record<string, unknown> };
  chainId: number;
  rpc: JsonRpcProvider;                    // reads: code exists? nonce key…
}
```

The adapter handles:

| `WalletRequest`                 | Translation                                                                                                                                                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getAccounts`                   | `[account.address]`                                                                                                                                                                                                 |
| `sendTransaction`               | build op → `pm_getPaymasterStubData`? → `eth_estimateUserOperationGas` → owner signs `userOpHash` → `pm_getPaymasterData`? → `eth_sendUserOperation` → poll `eth_getUserOperationReceipt` → return on-chain tx hash |
| `signMessage` / `signTypedData` | owner signature returned verbatim (ERC-1271 semantics documented)                                                                                                                                                   |
| `switchChain`                   | accepted iff `chainId === opts.chainId`, else 4901                                                                                                                                                                  |
| `custom: eth_sendUserOperation` | passthrough for advanced dapps                                                                                                                                                                                      |

Packing helpers (`packUserOp`, `getUserOpHash`, EIP-712 domain encoding) are
exported pure functions — they are the reusable "data structures" surface and
get exhaustive unit tests with known vectors.

---

## 4. Wire-protocol & extension changes

The documented `WalletRequest` union is unchanged — smart accounts ride the
existing `sendTransaction`/`signMessage`/`signTypedData` kinds. Two additions:

1. **Manifest capability flag** (protocol v1, backward-compatible):
   `WalletManifest.capabilities?: { smartAccounts?: boolean }` so the approval
   UI can badge smart accounts ("counterfactual deployment" notice on first
   send).
2. **Extension config**: per-chain `bundlers: Record<chainId, { url, paymasterUrl? }>`
   in options (the global `rpcUrl` remains the read path; bundlers are the
   write path for smart accounts). Dapp-facing methods `eth_sendUserOperation`
   etc. are **not** proxied by the merged provider in v1 — UserOps are
   internal to wallets.

## 5. Phases

### Phase A — Scope migration (mechanical, no behavior change)

- Rename all `packages/*` to `@mythdao/*`; update every import, README, and doc.
- Add `publishConfig.access = "public"` to the four libraries; keep examples/
  extension private.
- Acceptance: full workspace green (tsc, vitest, svelte-check, e2e) with zero
  `@wallitify` strings outside changelogs/history.

### Phase B — `@mythdao/wallet-adapters`: signer adapter extraction

- Move the handler logic from `sdk/src/ethers.ts` into
  `signerAdapter`; sdk re-exports it for compatibility (deprecated path).
- Acceptance: existing sdk tests pass against the new package; demo wallet
  switches to `signerAdapter` with no behavior change.

### Phase C — UserOp core (pure, heavily tested)

- `packUserOp` / `unpackAccountGasLimits` / `unpackGasFees` /
  `getUserOpHash` (v0.8 EIP-712) with vectors cross-checked against
  eth-infinitism test data.
- `BundlerClient` and `PaymasterClient` thin JSON-RPC wrappers (EIP-7769 /
  ERC-7677), injectable fetch for tests.
- Acceptance: hash of the canonical example op matches the reference
  implementation's known value.

### Phase D — `smartWalletAdapter`

- The full translation table above, incl. counterfactual initCode on first
  send and receipt polling with timeout.
- Reference account preset: **Safe-style minimal 7579 `execute`** encoding +
  a pluggable factory (we ship a demo factory address per chain in config,
  not in code).
- Acceptance: unit tests with a stub bundler/paymaster; e2e adds a
  "smart wallet" example page that registers through the adapter and the
  demo dapp sends a tx via the merged provider (approval → bundler stub →
  receipt).

### Phase E — Extension & UI integration

- Options: per-chain bundler/paymaster config UI (m3-svelte).
- Approval window: smart-account badge + "deploys on first use" notice from
  the manifest capability.
- Acceptance: e2e still green; new config round-trips; docs updated.

## 6. Risks / open questions

- **Bundler availability per chain**: config must tolerate "no bundler" —
  adapter surfaces `4901` (chain not supported for smart accounts) instead of
  failing obscurely.
- **userOpHash correctness** is the whole game: we pin v0.8 hashing with
  reference vectors before any UI work (Phase C gate).
- **ERC-1271 UX**: many dapps ecrecover `personal_sign` results; documented
  limitation + `capabilities.smartAccounts` flag lets the approval UI warn.
- **EntryPoint v0.9**: if it lands during implementation, `entryPoint`
  config + versioned packers keep the blast radius to Phase C code only.
- **Gas estimation variance** between bundlers: always call
  `eth_estimateUserOperationGas` per send; never cache gas across ops.
