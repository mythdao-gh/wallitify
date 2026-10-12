/**
 * ERC-4337 UserOperation packing and hashing for EntryPoint v0.8.
 * Pure functions — no I/O. Reference: eth-infinitism/account-abstraction
 * contracts/interfaces/PackedUserOperation.sol and core/Helpers.sol.
 */
import {
  AbiCoder,
  concat,
  dataSlice,
  getBytes,
  keccak256,
  toBeHex,
  toQuantity,
  zeroPadValue,
  type BigNumberish,
  type BytesLike,
} from "ethers";

/** Canonical EntryPoint v0.8 address (deterministic deployment, all chains). */
export const ENTRYPOINT_V08 =
  "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108" as const;

/** EIP-7702 initCode magic prefix (EntryPoint v0.8). */
export const EIP7702_INITCODE_PREFIX = "0x7702" as const;

/** Wire/user-facing UserOperation with unpacked gas + paymaster fields. */
export interface UserOperation {
  sender: string;
  nonce: bigint;
  /** factory address + factory calldata; "0x" once deployed. */
  factory: string | null;
  factoryData: string;
  callData: string;
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  paymaster: string | null;
  paymasterVerificationGasLimit: bigint;
  paymasterPostOpGasLimit: bigint;
  paymasterData: string | null;
  signature: string;
}

export const EMPTY_USER_OP: UserOperation = {
  sender: "0x0000000000000000000000000000000000000000",
  nonce: 0n,
  factory: null,
  factoryData: "0x",
  callData: "0x",
  callGasLimit: 0n,
  verificationGasLimit: 0n,
  preVerificationGas: 0n,
  maxFeePerGas: 0n,
  maxPriorityFeePerGas: 0n,
  paymaster: null,
  paymasterVerificationGasLimit: 0n,
  paymasterPostOpGasLimit: 0n,
  paymasterData: null,
  signature: "0x",
};

// ---------------------------------------------------------------------------
// Packing (wire format, packed fields)
// ---------------------------------------------------------------------------

/** Pack two uint128s into a bytes32: high = verificationGasLimit-ish, low = callGasLimit-ish. */
export function packUint128Pair(high: bigint, low: bigint): string {
  const packed = (high << 128n) | low;
  return zeroPadValue(toBeHex(packed), 32);
}

export function unpackUint128Pair(packed: BytesLike): {
  high: bigint;
  low: bigint;
} {
  const hex = concat([getBytes(packed)]);
  const n = BigInt(hex);
  return { high: n >> 128n, low: n & ((1n << 128n) - 1n) };
}

/** initCode = factory(20) || factoryData, or "0x" when no factory. */
export function packInitCode(
  op: Pick<UserOperation, "factory" | "factoryData">,
): string {
  if (!op.factory) return "0x";
  return concat([op.factory, op.factoryData]);
}

/** paymasterAndData = paymaster(20) || pmVerificationGas(16) || pmPostOpGas(16) || data. */
export function packPaymasterAndData(
  op: Pick<
    UserOperation,
    | "paymaster"
    | "paymasterVerificationGasLimit"
    | "paymasterPostOpGasLimit"
    | "paymasterData"
  >,
): string {
  if (!op.paymaster) return "0x";
  return concat([
    op.paymaster,
    zeroPadValue(toBeHex(op.paymasterVerificationGasLimit), 16),
    zeroPadValue(toBeHex(op.paymasterPostOpGasLimit), 16),
    op.paymasterData ?? "0x",
  ]);
}

export interface PackedUserOperationHex {
  sender: string;
  nonce: string;
  initCode: string;
  callData: string;
  accountGasLimits: string;
  preVerificationGas: string;
  gasFees: string;
  paymasterAndData: string;
  signature: string;
}

/** Pack an unpacked UserOperation into the on-chain wire shape. */
export function packUserOp(op: UserOperation): PackedUserOperationHex {
  return {
    sender: op.sender,
    nonce: toBeHex(op.nonce),
    initCode: packInitCode(op),
    callData: op.callData,
    accountGasLimits: packUint128Pair(op.verificationGasLimit, op.callGasLimit),
    preVerificationGas: toBeHex(op.preVerificationGas),
    gasFees: packUint128Pair(op.maxPriorityFeePerGas, op.maxFeePerGas),
    paymasterAndData: packPaymasterAndData(op),
    signature: op.signature,
  };
}

// ---------------------------------------------------------------------------
// Hashing (EIP-712, EntryPoint v0.8 domain)
// ---------------------------------------------------------------------------

const PACKED_USER_OP_TYPE =
  "PackedUserOperation(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData)";

const PACKED_USER_OP_TYPEHASH = keccak256(
  Buffer.from(PACKED_USER_OP_TYPE, "utf8"),
);

const EIP712_DOMAIN_TYPE =
  "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";

function encodePackedUserOp(
  op: PackedUserOperationHex,
  coder: AbiCoder,
): string {
  return coder.encode(
    [
      "bytes32",
      "address",
      "uint256",
      "bytes32",
      "bytes32",
      "bytes32",
      "uint256",
      "bytes32",
      "bytes32",
    ],
    [
      PACKED_USER_OP_TYPEHASH,
      op.sender,
      BigInt(op.nonce),
      keccak256(op.initCode),
      keccak256(op.callData),
      op.accountGasLimits,
      BigInt(op.preVerificationGas),
      op.gasFees,
      keccak256(op.paymasterAndData),
    ],
  );
}

/**
 * userOpHash per EntryPoint v0.8: an EIP-712 signature over the packed op
 * with domain { name: "ERC4337", version: "1", chainId, verifyingContract: entryPoint }.
 */
export function getUserOpHash(
  op: UserOperation,
  entryPoint: string,
  chainId: bigint,
): string {
  const coder = AbiCoder.defaultAbiCoder();
  const packed = packUserOp(op);

  const domainSeparator = keccak256(
    coder.encode(
      ["bytes32", "bytes32", "bytes32", "uint256", "address"],
      [
        keccak256(Buffer.from(EIP712_DOMAIN_TYPE, "utf8")),
        keccak256(Buffer.from("ERC4337", "utf8")),
        keccak256(Buffer.from("1", "utf8")),
        chainId,
        entryPoint,
      ],
    ),
  );

  const structHash = keccak256(encodePackedUserOp(packed, coder));

  return keccak256(concat(["0x1901", domainSeparator, structHash]));
}

/**
 * Convenience: build an op from parts with EMPTY_USER_OP defaults.
 */
export function userOp(
  partial: Partial<UserOperation> & { sender: string },
): UserOperation {
  return { ...EMPTY_USER_OP, ...partial };
}

/** Hex quantity helper (no leading zeros) for JSON-RPC params. */
export function hexQuantity(n: BigNumberish): string {
  return toQuantity(n);
}

/** dataSlice re-export for byte ranges (used by receipt parsing). */
export { dataSlice };
