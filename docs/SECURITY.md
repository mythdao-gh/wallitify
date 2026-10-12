# Wallitify Security Model

## Trust boundaries

| Layer                                 | Trust                                                  | Responsibility                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| In-page stub                          | **Untrusted host** — runs in the dapp's MAIN world     | Conduit only: exposes `window.wallitify`/`window.ethereum`, transfers `MessagePort`s. Holds no accounts, no permissions, no secrets. |
| Content script                        | Semi-trusted (ISOLATED world)                          | Dumb relay pump page port ↔ background `chrome.runtime.Port`. No permission logic.                                                   |
| Background service worker             | **Trusted**                                            | The ONLY place permissions are enforced: registry, grants, approvals, RPC, routing.                                                  |
| Wallet pages                          | Trusted for their own accounts, untrusted toward dapps | Hold keys; answer `WalletRequest`s; origin is observed by the extension, never self-declared.                                        |
| Extension UI (popup/options/approval) | Trusted                                                | Only extension-context surfaces; render origins, collect decisions.                                                                  |

## Invariants

1. **Permission enforcement lives only in the background.** A compromised
   page (or compromised content-script boundary) cannot mint grants — every
   account disclosure, signing request, and transaction is checked against
   the `(dappOrigin, walletOrigin, account)` grant store in the background.
2. **Wallet identity is observed, not declared.** The registry keys wallets
   by the frame origin the stub/content-script actually saw, not by anything
   the wallet claims. Approval UI always shows the wallet origin next to the
   self-declared name.
3. **Dual-origin prompts.** Every approval shows both the dapp origin and the
   wallet origin (plus account). A wallet can never see or approve for a
   different dapp than the one actually requesting.
4. **No secrets in the page.** Private keys never leave wallet pages. The
   stub and content script relay opaque request/response envelopes; only the
   wallet sees the payload and produces signatures.
5. **Timeouts bound every prompt.** Wallet requests and approvals time out
   (5 min default); a hung wallet cannot pin a dapp request forever.
6. **Minimal page surface.** The stub is a ~4KB audited IIFE with no
   dependencies and no dynamic code. Everything else crosses `MessagePort` /
   `chrome.runtime.Port` boundaries that the page cannot forge.

## Threat model notes

- **Malicious dapp**: can only request methods on accounts it was granted;
  signing always prompts (unless the user opted into session remember).
- **Malicious wallet**: can refuse or mis-sign for its own accounts but
  cannot see other wallets' accounts, cannot escalate beyond its granted
  methods, and can be blocked by origin in config.
- **Compromised page JS**: can call `window.ethereum.request` but every
  privileged call routes through the background's checks; page JS has no
  access to the grant store or other origins' sessions.
- **Replay / correlation**: wallet requests carry nonce-tagged ids; responses
  are matched per-channel (tabId + corr + id), so a response cannot be
  misrouted across tabs or wallets.

## Reporting

Open an issue describing the boundary crossed and a minimal reproduction.
