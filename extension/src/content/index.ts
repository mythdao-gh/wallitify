/**
 * Wallitify content script (ISOLATED world). Dumb bridge only:
 *   stub (page) --postMessage+transfer--> content script --runtime.Port--> background
 *
 * No business logic, no permissions. Every message is forwarded verbatim;
 * the background enforces everything.
 */

const STUB_SOURCE = "wallitify-stub";
const CONTENT_SOURCE = "wallitify-content";
const MSG_REGISTER_PORT = "register-port";
const MSG_DAPP_PORT = "dapp-port";
const MSG_REGISTER_ACK = "register-ack";
const MSG_WALLET_EVENT = "wallet-event";

interface PortEnvelope {
  source: string;
  type: string;
  meta?: unknown;
  data?: unknown;
}

/** One background Port per tab, used for all wallet+dapp traffic. */
let bgPort: chrome.runtime.Port | null = null;

function ensureBgPort(): chrome.runtime.Port {
  if (bgPort) return bgPort;
  bgPort = chrome.runtime.connect({ name: "wallitify-tab" });
  bgPort.onDisconnect.addListener(() => {
    bgPort = null;
  });
  bgPort.onMessage.addListener((msg: unknown) => {
    // background -> page: acks and wallet events
    const m = msg as { kind?: string; data?: unknown };
    if (m?.kind === MSG_REGISTER_ACK) {
      postToPage({ source: CONTENT_SOURCE, type: MSG_REGISTER_ACK, data: m.data });
    } else if (m?.kind === MSG_WALLET_EVENT) {
      postToPage({ source: CONTENT_SOURCE, type: MSG_WALLET_EVENT, data: m.data });
    }
  });
  return bgPort;
}

function postToPage(env: PortEnvelope, ports?: MessagePort[]): void {
  if (ports && ports.length > 0) {
    window.postMessage(env, window.location.origin, ports);
  } else {
    window.postMessage(env, window.location.origin);
  }
}

/** Counterpart registry of page-side ports by correlation id. */
const pagePorts = new Map<string, MessagePort>();
let nextCorr = 0;

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window) return;
  if (event.origin !== window.location.origin) return;
  const env = event.data as PortEnvelope | null;
  if (!env || typeof env !== "object" || env.source !== STUB_SOURCE) return;

  const port = event.ports?.[0];
  if (!port) return;

  const corr = `corr:${nextCorr++}`;
  pagePorts.set(corr, port);

  // Relay everything arriving on the page port to the background.
  port.onmessage = (e: MessageEvent) => {
    try {
      ensureBgPort().postMessage({ kind: env.type, corr, data: e.data });
    } catch {
      // background went away; drop
    }
  };
  port.start();

  // Register with the background so it can correlate the registration.
  ensureBgPort().postMessage({
    kind: env.type === MSG_REGISTER_PORT ? "register" : "dapp",
    corr,
    meta: env.meta,
    pageOrigin: window.location.origin,
  });
});

// background -> page port relay is handled in ensureBgPort.onMessage above.
