/**
 * Passkey ceremony runner (T-8.8): the MAIN-world stub executes
 * navigator.credentials create/get on behalf of the extension core, returning the raw
 * authenticator bytes (the autolift funding flow hashes these on-chain / in-guest).
 *
 * The extension validates rpId ↔ origin BEFORE the ceremony reaches us; here we simply
 * execute the platform authenticator call and serialize the result.
 */

import {
  MSG_PASSKEY_CEREMONY,
  MSG_PASSKEY_RESULT,
  onContentMessage,
  postToContent,
} from "./transport.js";

/** Loose wire shape (validated upstream by the extension). */
interface CeremonyRequest {
  rpId: string;
  challenge: string; // hex, 32 bytes
  mode: "get" | "create";
  allowCredentials?: string[];
  userBinding?: string; // hex, 32 bytes (create)
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2) || "0", 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "0x";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** P-256 public key from an attestation: COSE EC2 (spec) or SPKI DER (Chrome's
 * virtual authenticator returns SPKI). */
function extractP256Point(pk: Uint8Array): { x: Uint8Array; y: Uint8Array } {
  if (pk[0] === 0x30) {
    // SPKI DER for P-256 ends with the 65-byte uncompressed point (0x04 ‖ x ‖ y).
    const point = pk.slice(pk.length - 65);
    if (point[0] !== 0x04) throw new Error("spki: expected uncompressed point");
    return { x: point.slice(1, 33), y: point.slice(33, 65) };
  }
  return coseEc2Point(pk);
}

/** Minimal CBOR reader for the COSE EC2 public key attestation returns. */
function coseEc2Point(cose: Uint8Array): { x: Uint8Array; y: Uint8Array } {
  let pos = 0;
  const readByte = (): number => {
    const b = cose[pos++];
    if (b === undefined) throw new Error("cose: truncated");
    return b;
  };
  const readLen = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) return readByte();
    if (info === 25) return (readByte() << 8) | readByte();
    throw new Error("cose: unsupported length");
  };
  const readItem = (): { key: number | null; bytes: Uint8Array | null } => {
    const head = readByte();
    const major = head >> 5;
    const info = head & 31;
    if (major === 1) return { key: null, bytes: new Uint8Array(0) }; // skip floats etc.
    const value = major === 0 ? info : major === 1 ? -1 - info : null;
    if (major === 0 || major === 1) return { key: value, bytes: new Uint8Array(0) };
    if (major === 2) {
      const len = readLen(info);
      const bytes = cose.slice(pos, pos + len);
      pos += len;
      return { key: null, bytes };
    }
    if (major === 5) return { key: readLen(info), bytes: new Uint8Array(0) }; // map
    throw new Error(`cose: unsupported major type ${major}`);
  };
  const map = readItem();
  if (map.key === null) throw new Error("cose: expected map");
  let x: Uint8Array | null = null;
  let y: Uint8Array | null = null;
  for (let i = 0; i < map.key; i++) {
    const k = readItem();
    const v = readItem();
    if (k.key === -2) x = v.bytes;
    if (k.key === -3) y = v.bytes;
  }
  if (!x || !y || x.length !== 32 || y.length !== 32)
    throw new Error("cose: no EC2 P-256 point");
  return { x, y };
}

async function run(req: CeremonyRequest): Promise<Record<string, string>> {
  const challenge = hexToBytes(req.challenge) as BufferSource;
  if (req.mode === "create") {
    const userId = hexToBytes(req.userBinding ?? "") as BufferSource;
    const cred = (await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: { name: req.rpId },
        user: { id: userId, name: "wallitify-passkey", displayName: "Wallitify passkey" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }], // ES256 (P-256)
        attestation: "none",
        authenticatorSelection: {
          authenticatorAttachment: "platform",
          residentKey: "required",
          userVerification: "preferred",
        },
      },
    })) as PublicKeyCredential;
    const att = cred.response as AuthenticatorAttestationResponse;
    const pk = att.getPublicKey();
    if (!pk) throw new Error("authenticator returned no public key");
    const { x, y } = extractP256Point(new Uint8Array(pk));
    return {
      credentialId: bytesToHex(new Uint8Array(cred.rawId)),
      clientDataJSON: bytesToHex(new Uint8Array(att.clientDataJSON)),
      authenticatorData: bytesToHex(new Uint8Array(att.getAuthenticatorData())),
      signature: "0x", // attestation signatures are the RA's lane, not the user's
      publicKeyX: bytesToHex(x),
      publicKeyY: bytesToHex(y),
    };
  }
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge,
      rpId: req.rpId,
      allowCredentials: (req.allowCredentials ?? []).map((id) => ({
        type: "public-key" as const,
        id: hexToBytes(id) as BufferSource,
      })),
      userVerification: "preferred",
    },
  })) as PublicKeyCredential;
  const assn = cred.response as AuthenticatorAssertionResponse;
  const result: Record<string, string> = {
    credentialId: bytesToHex(new Uint8Array(cred.rawId)),
    clientDataJSON: bytesToHex(new Uint8Array(assn.clientDataJSON)),
    authenticatorData: bytesToHex(new Uint8Array(assn.authenticatorData)),
    signature: bytesToHex(new Uint8Array(assn.signature)),
  };
  if (assn.userHandle) result.userHandle = bytesToHex(new Uint8Array(assn.userHandle));
  return result;
}

/** Wire the ceremony listener (called once from the stub's install). */
export function installPasskeyCeremony(): void {
  onContentMessage((env) => {
    if (env.type !== MSG_PASSKEY_CEREMONY) return;
    const meta = (env.meta ?? {}) as { id?: string };
    run(env.data as CeremonyRequest)
      .then((result) => postToContent(MSG_PASSKEY_RESULT, meta, { result }))
      .catch((err: unknown) =>
        postToContent(MSG_PASSKEY_RESULT, meta, {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
  });
}
