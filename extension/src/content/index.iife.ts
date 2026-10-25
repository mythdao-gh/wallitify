/**
 * Wallitify content script (ISOLATED world). Dumb relay bridge only:
 *   stub (page) --postMessage+MessagePort--> content script --runtime.Port--> background
 *
 * Background messages arrive with a `corr` tag identifying the page port;
 * we look the port up and pump the payload onto it. No business logic, no
 * permissions — enforcement lives in the background.
 */

/**
 * Inject the in-page stub (MAIN world) via a script tag. MV3's `world:
 * "MAIN"` content-script option is Chrome-only; a script tag works in both
 * Chrome and Firefox. The stub is listed in web_accessible_resources.
 */
function injectStub(): void {
  const script = document.createElement("script");
  script.src = chrome.runtime.getURL("stub.js");
  script.async = false;
  script.onload = () => script.remove();
  (document.head ?? document.documentElement).prepend(script);
}
injectStub();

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

interface BgMessage {
  kind?: string;
  corr?: string;
  data?: unknown;
}

let bgPort: chrome.runtime.Port | null = null;

/** corr -> page-side MessagePort owned by this content script. */
const pagePorts = new Map<string, MessagePort>();
let nextCorr = 0;

function postToPage(env: PortEnvelope, ports?: MessagePort[]): void {
  if (ports && ports.length > 0) {
    window.postMessage(env, window.location.origin, ports);
  } else {
    window.postMessage(env, window.location.origin);
  }
}

function handleBgMessage(msg: unknown): void {
  const m = msg as BgMessage;
  if (typeof m?.kind !== "string") return;

  // Page-directed envelopes (no port correlation).
  if (m.kind === MSG_REGISTER_ACK) {
    postToPage({
      source: CONTENT_SOURCE,
      type: MSG_REGISTER_ACK,
      data: m.data,
    });
    return;
  }
  if (m.kind === MSG_WALLET_EVENT) {
    postToPage({
      source: CONTENT_SOURCE,
      type: MSG_WALLET_EVENT,
      data: m.data,
    });
    return;
  }
  if (m.kind === "passkey-ceremony") {
    postToPage({
      source: CONTENT_SOURCE,
      type: "passkey-ceremony",
      meta: { id: m.corr },
      data: m.data,
    });
    return;
  }

  // Correlated port relays: wallet-request, dapp-response, dapp-event.
  if (typeof m.corr !== "string") return;
  const port = pagePorts.get(m.corr);
  if (!port) return;
  try {
    port.postMessage(m.data);
  } catch {
    pagePorts.delete(m.corr);
  }
}

function ensureBgPort(): chrome.runtime.Port {
  if (bgPort) return bgPort;
  bgPort = chrome.runtime.connect({ name: "wallitify-tab" });
  bgPort.onDisconnect.addListener(() => {
    bgPort = null;
    // Fail all page ports so pending stub requests reject.
    for (const [corr, port] of pagePorts) {
      try {
        port.postMessage({
          id: undefined,
          type: "disconnect",
          error: { code: 4900, message: "Extension disconnected" },
        });
        port.close();
      } catch {
        // already closed
      }
      pagePorts.delete(corr);
    }
  });
  bgPort.onMessage.addListener(handleBgMessage);
  return bgPort;
}

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window) return;
  if (event.origin !== window.location.origin) return;
  const env = event.data as PortEnvelope | null;
  if (!env || typeof env !== "object" || env.source !== STUB_SOURCE) return;

  // Passkey ceremony results come as plain window messages (no port).
  if (env.type === "passkey-result") {
    const meta = (env.meta ?? {}) as { id?: string };
    if (typeof meta.id === "string") {
      ensureBgPort().postMessage({
        kind: "passkey-result",
        corr: meta.id,
        data: env.data,
      });
    }
    return;
  }

  const port = event.ports?.[0];
  if (!port) return;

  const corr = `corr:${nextCorr++}`;
  pagePorts.set(corr, port);

  // Relay everything arriving on the page port up to the background.
  port.onmessage = (e: MessageEvent) => {
    try {
      ensureBgPort().postMessage({ kind: "relay", corr, data: e.data });
    } catch {
      // background went away; drop
    }
  };
  port.start();

  // Announce the channel so the background can classify it.
  ensureBgPort().postMessage({
    kind:
      env.type === MSG_REGISTER_PORT
        ? "register"
        : env.type === MSG_DAPP_PORT
          ? "dapp"
          : "relay",
    corr,
    meta: env.meta,
    pageOrigin: window.location.origin,
  });
});
