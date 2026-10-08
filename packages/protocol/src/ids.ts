/** ID generation and nonce-tagged correlation helpers. */

let counter = 0;

/** Generate a request id that is unique within this realm. */
export function nextId(prefix = "req"): string {
  counter = (counter + 1) % Number.MAX_SAFE_INTEGER;
  const rand =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e12).toString(36)}`;
  return `${prefix}:${rand}:${counter}`;
}

/**
 * Nonce-tagged correlation: every outbound message gets a nonce so that a
 * response can be matched unambiguously even if ids are reused or forged.
 */
export interface Nonced<T> {
  nonce: string;
  payload: T;
}

export function tag<T>(payload: T): Nonced<T> {
  return { nonce: nextId("nonce"), payload };
}

export function matchesNonce<T>(msg: unknown, nonce: string): msg is Nonced<T> {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as { nonce?: unknown }).nonce === nonce
  );
}
