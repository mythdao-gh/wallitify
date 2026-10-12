/**
 * Port transfer bridge: stub (MAIN world) <-> content script (ISOLATED world)
 * via window.postMessage with MessagePort transfer.
 *
 * Only two envelope types ever cross this boundary; anything else is ignored.
 * The `source` discriminator lets both directions distinguish their own
 * echoes (postMessage to window is delivered to all frames including self).
 */

export const STUB_SOURCE = "wallitify-stub";
export const CONTENT_SOURCE = "wallitify-content";

export const MSG_REGISTER_PORT = "register-port";
export const MSG_DAPP_PORT = "dapp-port";
export const MSG_REGISTER_ACK = "register-ack";
export const MSG_WALLET_EVENT = "wallet-event";
export const MSG_PROVIDER_READY = "provider-ready";

export interface PortEnvelope {
  source: string;
  type: string;
  meta?: unknown;
  data?: unknown;
}

/**
 * Transfer a MessagePort from the stub to the content script.
 * The port travels in `event.ports[0]`.
 */
export function transferPortToContent(
  type: string,
  port: MessagePort,
  meta?: unknown,
): void {
  const envelope: PortEnvelope = { source: STUB_SOURCE, type };
  if (meta !== undefined) envelope.meta = meta;
  window.postMessage(envelope, window.location.origin, [port]);
}

/** Stub-side listener for content-script envelopes. Returns an unsubscribe fn. */
export function onContentMessage(
  handler: (env: PortEnvelope, ports: readonly MessagePort[]) => void,
): () => void {
  const listener = (event: MessageEvent) => {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;
    const env = event.data as PortEnvelope | null;
    if (!env || typeof env !== "object" || env.source !== CONTENT_SOURCE)
      return;
    handler(env, event.ports ?? []);
  };
  window.addEventListener("message", listener);
  return () => window.removeEventListener("message", listener);
}
