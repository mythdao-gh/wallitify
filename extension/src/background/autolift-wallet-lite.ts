/**
 * The pubkey accessor without the wallet's heavy import chain (noble/adapters) — safe
 * to import at background top level; the wallet module itself loads lazily.
 */
let currentPubkey: string | null = null;

export function setAutoliftPubkey(pubkey: string): void {
  currentPubkey = pubkey;
}

/** The enrolled SLH-DSA pubkey — passkey user.id binding for the funding flow. */
export function getAutoliftPubkey(): string | null {
  return currentPubkey;
}
