import { z } from "zod";

/**
 * Wallitify wallet wire protocol, apiVersion 1.
 * The normative description lives in docs/WALLET_API.md; this module is the
 * executable schema. Bump PROTOCOL_VERSION on any breaking change.
 */
export const PROTOCOL_VERSION = 1 as const;

export const AddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "must be a 20-byte hex address");
export type Address = z.infer<typeof AddressSchema>;

export const HexDataSchema = z
  .string()
  .regex(/^0x(?:[0-9a-fA-F]{2})*$/, "must be even-length hex data");

/** EIP-1559 / legacy compatible transaction description. */
export const TransactionLikeSchema = z.object({
  to: AddressSchema.optional(),
  value: HexDataSchema.optional(),
  data: HexDataSchema.optional(),
  nonce: z.number().int().nonnegative().optional(),
  gasLimit: HexDataSchema.optional(),
  gasPrice: HexDataSchema.optional(),
  maxFeePerGas: HexDataSchema.optional(),
  maxPriorityFeePerGas: HexDataSchema.optional(),
  chainId: z.number().int().positive().optional(),
  type: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  accessList: z
    .array(
      z.object({ address: AddressSchema, storageKeys: z.array(HexDataSchema) }),
    )
    .optional(),
});
export type TransactionLike = z.infer<typeof TransactionLikeSchema>;

export const TypedDataSchema = z.object({
  domain: z.record(z.string(), z.unknown()),
  types: z.record(
    z.string(),
    z.array(z.object({ name: z.string(), type: z.string() })),
  ),
  primaryType: z.string(),
  message: z.record(z.string(), z.unknown()),
});
export type TypedData = z.infer<typeof TypedDataSchema>;

/** Signature schemes supported by the mintSignature request kind. */
export const SignatureSchemeSchema = z.enum([
  "slh-dsa-sha2-128s",
  "ecdsa-secp256k1",
  "passkey",
]);
export type SignatureScheme = z.infer<typeof SignatureSchemeSchema>;

export const ExecutionPermissionMethodSchema = z.enum([
  "wallet_getSupportedExecutionPermissions",
  "wallet_requestExecutionPermissions",
  "wallet_getGrantedExecutionPermissions",
  "wallet_revokeExecutionPermission",
]);
export type ExecutionPermissionMethod = z.infer<typeof ExecutionPermissionMethodSchema>;

/** Requests the extension sends TO a wallet. */
export const WalletRequestSchema = z.discriminatedUnion("kind", [
  z.object({ id: z.string(), kind: z.literal("getAccounts") }),
  z.object({
    id: z.string(), kind: z.literal("executionPermission"),
    address: AddressSchema,
    dappOrigin: z.string(),
    chainId: z.number().int().positive(),
    method: ExecutionPermissionMethodSchema,
    params: z.array(z.unknown()),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("mintSignature"),
    address: AddressSchema,
    scheme: SignatureSchemeSchema,
    /** The 32-byte digest to sign (hex, 0x-prefixed). */
    digest: HexDataSchema,
  }),
  z.object({
    id: z.string(),
    kind: z.literal("signMessage"),
    address: AddressSchema,
    /** UTF-8 message text (personal_sign semantics). */
    message: z.string(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("signTypedData"),
    address: AddressSchema,
    typedData: TypedDataSchema,
  }),
  z.object({
    id: z.string(),
    kind: z.literal("sendTransaction"),
    address: AddressSchema,
    tx: TransactionLikeSchema,
  }),
  z.object({
    id: z.string(),
    kind: z.literal("switchChain"),
    chainId: z.number().int().positive(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("custom"),
    method: z.string(),
    params: z.unknown().optional(),
  }),
]);

/**
 * passkeyAssertion requests ride the dapp-facing channel (wallitify_passkeyAssertion)
 * and are answered by the extension CORE (the ceremony runs on the caller's tab,
 * origin-validated) — they are not routed to wallets. The result shape wallets and
 * builders consume (all hex-encoded, raw authenticator bytes for on-chain/guest use).
 */
export const PasskeyAssertionRequestSchema = z.object({
  rpId: z.string().min(1),
  /** 32-byte challenge, hex. */
  challenge: HexDataSchema,
  mode: z.enum(["get", "create"]),
  /** create-mode: allowed credential ids (hex). */
  allowCredentials: z.array(HexDataSchema).optional(),
  /** create-mode: 32-byte user.id binding (hex). */
  userBinding: HexDataSchema.optional(),
});
export type PasskeyAssertionRequest = z.infer<typeof PasskeyAssertionRequestSchema>;

export const PasskeyAssertionResultSchema = z.object({
  credentialId: HexDataSchema,
  clientDataJSON: HexDataSchema,
  authenticatorData: HexDataSchema,
  signature: HexDataSchema,
  userHandle: HexDataSchema.optional(),
  /** create-mode: the new credential's P-256 point (hex, 32 bytes each). */
  publicKeyX: HexDataSchema.optional(),
  publicKeyY: HexDataSchema.optional(),
});
export type PasskeyAssertionResult = z.infer<typeof PasskeyAssertionResultSchema>;
export type WalletRequest = z.infer<typeof WalletRequestSchema>;
export type WalletRequestKind = WalletRequest["kind"];

/** Responses FROM a wallet. Either result or error, never both. */
export const WalletResponseSchema = z.object({
  id: z.string(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
      data: z.unknown().optional(),
    })
    .optional(),
});
export type WalletResponse = z.infer<typeof WalletResponseSchema>;

/** Metadata a wallet declares at registration time. */
export const WalletManifestSchema = z.object({
  name: z.string().min(1).max(64),
  icon: z.string().max(2048).optional(),
  /** Wallet-advertised URL; informational only, origin is observed by the stub. */
  url: z.string().max(2048).optional(),
  /**
   * Optional capability flags (protocol v1, backward-compatible). The
   * extension uses these for UI badges — never for enforcement.
   */
  capabilities: z
    .object({
      /** Accounts are ERC-4337 smart accounts (may be counterfactual). */
      smartAccounts: z.boolean().optional(),
      executionPermissions: z.boolean().optional(),
    })
    .optional(),
});
export type WalletManifest = z.infer<typeof WalletManifestSchema>;

/** Events the extension pushes TO a wallet over its reverse port. */
export const WalletEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("permissionRevoked"),
    dappOrigin: z.string(),
    accounts: z.array(AddressSchema),
  }),
  z.object({ type: z.literal("disconnect") }),
  z.object({
    type: z.literal("chainChanged"),
    chainId: z.number().int().positive(),
  }),
]);
export type WalletEvent = z.infer<typeof WalletEventSchema>;

/** Stub → content-script envelope when transferring a wallet registration port. */
export const REGISTER_PORT_MESSAGE = "wallitify:register-port" as const;
/** Stub → content-script envelope when transferring a dapp-provider port. */
export const DAPP_PORT_MESSAGE = "wallitify:dapp-port" as const;
