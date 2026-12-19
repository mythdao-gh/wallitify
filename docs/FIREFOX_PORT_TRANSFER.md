# Phase 1 spike note: MessagePort transfer across the extension boundary

## Question

Can a `MessagePort` created in page (MAIN world) context be transferred to the
background service worker so the wallet↔extension channel is a real port rather
than a message relay?

## Findings

- **Page → content script**: `window.postMessage(envelope, origin, [port])`
  transfers ports across the MAIN→ISOLATED world boundary in Chrome and
  Firefox. This is the mechanism `packages/stub` uses; the content script
  receives the port in `event.ports`.
- **Content script → background**: `runtime.Port.postMessage` and
  `runtime.sendMessage` do **not** support transferable objects on any current
  browser. The `MessagePort` cannot be forwarded to the background directly.

## Decision

The content script (`extension/src/content/index.ts`) acts as a **relay pump**:
it owns the page-side `MessagePort`, forwards every message over the
`chrome.runtime.Port` to the background (tagged with a correlation id), and
pumps background replies back onto the page port. Semantics are identical to a
direct port (ordered, bidirectional, close-detectable) at the cost of one
structured-clone per hop. This works uniformly on Chrome and Firefox, so the
Firefox risk flagged in PLAN.md is retired: no browser-specific fallback is
needed.

## Consequence

`window.wallitify.register()` and the injected provider are
transport-agnostic; only the content script knows about the relay. Wire shapes
are defined in `@mythdao/wallet-protocol` and validated with zod at the background
boundary.
