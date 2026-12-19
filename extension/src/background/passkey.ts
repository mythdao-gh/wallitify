/**
 * passkeyAssertion (T-8.8): the extension-core WebAuthn capability.
 *
 * A page asks for a passkey ceremony via the dapp-facing method
 * `wallitify_passkeyAssertion`. The ceremony runs on the CALLER's own tab (the
 * MAIN-world stub), so the platform authenticator binds the assertion to the
 * page's real origin. We validate that the requested rpId is the tab's
 * registrable domain (or a parent of its host) before showing the approval —
 * otherwise the assertion would not verify anyway and the UX would lie.
 */

import {
  ErrorCodes,
  PasskeyAssertionRequestSchema,
  ProtocolError,
  type PasskeyAssertionRequest,
  type PasskeyAssertionResult,
} from "@mythdao/wallet-protocol";

/** host == rpId or host is a subdomain of rpId (WebAuthn registrable-domain rule). */
export function rpIdMatchesOrigin(rpId: string, origin: string): boolean {
  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return false;
  }
  if (!host) return false;
  const want = rpId.toLowerCase();
  host = host.toLowerCase();
  return host === want || host.endsWith(`.${want}`);
}

/** Validate a passkeyAssertion request against the calling tab's origin. */
export function validatePasskeyAssertion(
  dappOrigin: string,
  req: PasskeyAssertionRequest,
): void {
  const challengeBytes = (req.challenge.length - 2) / 2;
  if (challengeBytes !== 32)
    throw new ProtocolError(
      ErrorCodes.InvalidParams,
      "passkeyAssertion: challenge must be 32 bytes",
    );
  if (req.mode === "create") {
    if (!req.userBinding || (req.userBinding.length - 2) / 2 !== 32)
      throw new ProtocolError(
        ErrorCodes.InvalidParams,
        "passkeyAssertion(create): userBinding must be 32 bytes",
      );
  }
  if (!rpIdMatchesOrigin(req.rpId, dappOrigin))
    throw new ProtocolError(
      ErrorCodes.Unauthorized,
      `passkeyAssertion: rpId ${req.rpId} does not cover origin ${dappOrigin}`,
    );
}

export interface PasskeyCeremonyTransport {
  /** Run the ceremony on the tab (relayed to the MAIN-world stub); raw bytes back. */
  runCeremony(tabId: number, req: PasskeyAssertionRequest): Promise<PasskeyAssertionResult>;
}

export async function runPasskeyAssertion(
  tabId: number,
  dappOrigin: string,
  params: unknown,
  transport: PasskeyCeremonyTransport,
  /** create-mode default user binding (the autolift wallet's SLH-DSA pubkey). */
  defaultUserBinding?: () => string | null,
): Promise<PasskeyAssertionResult> {
  let raw = params;
  if (
    raw &&
    typeof raw === "object" &&
    (raw as { mode?: string }).mode === "create" &&
    !(raw as { userBinding?: string }).userBinding &&
    defaultUserBinding
  ) {
    const binding = defaultUserBinding();
    if (binding) raw = { ...(raw as object), userBinding: binding };
  }
  const parsed = PasskeyAssertionRequestSchema.safeParse(raw);
  if (!parsed.success)
    throw new ProtocolError(
      ErrorCodes.InvalidParams,
      `passkeyAssertion: ${parsed.error.issues[0]?.message ?? "bad request"}`,
    );
  validatePasskeyAssertion(dappOrigin, parsed.data);
  return transport.runCeremony(tabId, parsed.data);
}
