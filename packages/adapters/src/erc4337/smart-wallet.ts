/**
 * smartWalletAdapter: translation layer from an ERC-4337 smart account to a
 * Wallitify WalletHandler. Composes an owner handler (which signs the
 * userOpHash digest) with bundler/paymaster JSON-RPC.
 *
 * Flow for sendTransaction:
 *   build op → (paymaster stub) → estimate gas → fee data →
 *   (paymaster final data) → owner signs userOpHash → send → poll receipt →
 *   return on-chain tx hash.
 */
import { getBytes, hashMessage, isHexString, TypedDataEncoder, type Provider } from "ethers";
import {
  ErrorCodes,
  ProtocolError,
  type TransactionLike,
  type WalletRequest,
} from "@mythdao/wallet-protocol";
import {
  ENTRYPOINT_V08,
  getUserOpHash,
  userOp,
  type UserOperation,
} from "./userop.js";
import { createBundlerClient, type BundlerClient } from "./bundler.js";
import { createPaymasterClient, type PaymasterClient } from "./paymaster.js";
import { encodeExecuteCall, encodeGetNonce } from "./execute.js";
import { SIGN_DIGEST_METHOD } from "../signer.js";

export type OwnerHandler = (req: WalletRequest) => Promise<unknown>;

export interface SmartAccountSpec {
  /** Smart account address; counterfactual (not yet deployed) is allowed. */
  address: string;
  /** Deploys the account on first use when not yet on-chain. */
  factory?: {
    address: string;
    /** Factory calldata that deploys THIS account (e.g. createAccount(owner, salt)). */
    factoryData: string;
  };
  /**
   * callData encoder for a single call. Defaults to the minimal
   * `execute(address,uint256,bytes)` (SimpleAccount / 7579-compatible).
   */
  encodeCall?: (to: string, value: bigint, data: string) => string;
}

export interface SmartWalletOptions {
  /** Inner handler that owns the smart account — must support eth_signDigest. */
  owner: OwnerHandler;
  account: SmartAccountSpec;
  chainId: number;
  /** Chain-read provider (deployment check, nonce, fee data). */
  rpc: Provider;
  entryPoint?: string;
  /**
   * Owner signature format for the userOpHash. "rsv65" (default) requires the
   * classic 65-byte rsv signature; "raw" accepts any hex signature — for
   * accounts whose verification scheme takes an arbitrary-length signature
   * over the digest (e.g. SLH-DSA smart accounts).
   */
  ownerSignatureFormat?: "rsv65" | "raw";
  /**
   * Floors applied AFTER bundler estimation: accounts with heavy on-chain
   * verification (e.g. SLH-DSA's ~2.5M verify gas, 7.8KB signature calldata)
   * must not let bundler estimates undercut what on-chain verification needs.
   */
  gasFloors?: {
    verificationGasLimit?: bigint;
    preVerificationGas?: bigint;
    callGasLimit?: bigint;
  };
  bundler?: { url: string; fetchImpl?: typeof fetch };
  paymaster?: {
    url: string;
    context?: Record<string, unknown>;
    fetchImpl?: typeof fetch;
  };
  /** Opt-in, wallet-owned permission handler. It must verify deployments and confirm the exact grant. */
  executionPermission?: (req: Extract<WalletRequest, { kind: "executionPermission" }>) => Promise<unknown>;
  /** Receipt polling. */
  receiptTimeoutMs?: number;
  receiptPollMs?: number;
  /** Injectable clients for tests (skip network wiring). */
  bundlerClient?: BundlerClient;
  paymasterClient?: PaymasterClient;
}

export const DEFAULT_RECEIPT_TIMEOUT_MS = 60_000;
export const DEFAULT_RECEIPT_POLL_MS = 2_000;

async function signDigest(
  owner: OwnerHandler,
  ownerAddress: string,
  digest: string,
  format: "rsv65" | "raw",
): Promise<string> {
  const result = await owner({
    id: "smart-owner-sign",
    kind: "custom",
    method: SIGN_DIGEST_METHOD,
    params: [ownerAddress, digest],
  });
  if (typeof result !== "string") {
    throw new ProtocolError(
      ErrorCodes.InternalError,
      "owner did not return a valid digest signature",
    );
  }
  if (format === "raw" ? !/^0x[0-9a-fA-F]+$/.test(result) : !/^0x[0-9a-fA-F]{130}$/.test(result)) {
    throw new ProtocolError(
      ErrorCodes.InternalError,
      "owner did not return a valid digest signature",
    );
  }
  return result;
}

export function smartWalletAdapter(
  opts: SmartWalletOptions,
): (req: WalletRequest) => Promise<unknown> {
  const entryPoint = opts.entryPoint ?? ENTRYPOINT_V08;
  const bundler =
    opts.bundlerClient ??
    (opts.bundler
      ? createBundlerClient({
          url: opts.bundler.url,
          entryPoint,
          ...(opts.bundler.fetchImpl !== undefined
            ? { fetchImpl: opts.bundler.fetchImpl }
            : {}),
        })
      : null);
  const paymaster =
    opts.paymasterClient ??
    (opts.paymaster
      ? createPaymasterClient({
          url: opts.paymaster.url,
          entryPoint,
          chainId: opts.chainId,
          ...(opts.paymaster.context !== undefined
            ? { context: opts.paymaster.context }
            : {}),
          ...(opts.paymaster.fetchImpl !== undefined
            ? { fetchImpl: opts.paymaster.fetchImpl }
            : {}),
        })
      : null);
  const encodeCall = opts.account.encodeCall ?? encodeExecuteCall;

  async function requireBundler(): Promise<BundlerClient> {
    if (!bundler) {
      throw new ProtocolError(
        ErrorCodes.ChainDisconnected,
        `no bundler configured for chain ${opts.chainId}`,
      );
    }
    return bundler;
  }

  async function ownerAddress(): Promise<string> {
    const accounts = await opts.owner({
      id: "smart-owner-accounts",
      kind: "getAccounts",
    });
    const first = Array.isArray(accounts) ? accounts[0] : undefined;
    if (typeof first !== "string") {
      throw new ProtocolError(
        ErrorCodes.InternalError,
        "owner handler returned no accounts",
      );
    }
    return first;
  }

  async function currentNonce(): Promise<bigint> {
    const raw = await opts.rpc.call({
      to: entryPoint,
      data: encodeGetNonce(opts.account.address),
    });
    return BigInt(raw);
  }

  async function isDeployed(): Promise<boolean> {
    const code = await opts.rpc.getCode(opts.account.address);
    return code !== "0x" && code !== "0x0";
  }

  async function buildOp(
    tx: TransactionLike,
    from: string,
  ): Promise<UserOperation> {
    const client = await requireBundler();
    const owner = await ownerAddress();

    const callData = encodeCall(
      tx.to ?? "0x0000000000000000000000000000000000000000",
      tx.value !== undefined ? BigInt(tx.value) : 0n,
      tx.data ?? "0x",
    );

    const [nonce, deployed, feeData] = await Promise.all([
      currentNonce(),
      isDeployed(),
      opts.rpc.getFeeData(),
    ]);

    let op = userOp({
      sender: opts.account.address,
      nonce,
      callData,
      maxFeePerGas:
        tx.maxFeePerGas !== undefined
          ? BigInt(tx.maxFeePerGas)
          : (feeData.maxFeePerGas ?? 0n),
      maxPriorityFeePerGas:
        tx.maxPriorityFeePerGas !== undefined
          ? BigInt(tx.maxPriorityFeePerGas)
          : (feeData.maxPriorityFeePerGas ?? 0n),
    });

    if (!deployed) {
      if (!opts.account.factory) {
        throw new ProtocolError(
          ErrorCodes.InternalError,
          `smart account ${opts.account.address} is not deployed and no factory configured`,
        );
      }
      op = {
        ...op,
        factory: opts.account.factory.address,
        factoryData: opts.account.factory.factoryData,
      };
    }

    // Paymaster stub (for estimation) then final data (before signing).
    if (paymaster) {
      const stub = await paymaster.getPaymasterStubData(op);
      op = {
        ...op,
        paymaster: stub.paymaster,
        paymasterData: stub.paymasterData,
        ...(stub.paymasterVerificationGasLimit !== undefined
          ? {
              paymasterVerificationGasLimit: stub.paymasterVerificationGasLimit,
            }
          : {}),
        ...(stub.paymasterPostOpGasLimit !== undefined
          ? { paymasterPostOpGasLimit: stub.paymasterPostOpGasLimit }
          : {}),
      };
    }

    const gas = await client.estimateUserOperationGas(op);
    op = {
      ...op,
      callGasLimit: gas.callGasLimit,
      verificationGasLimit: gas.verificationGasLimit,
      preVerificationGas: gas.preVerificationGas,
      ...(gas.paymasterVerificationGasLimit !== undefined
        ? { paymasterVerificationGasLimit: gas.paymasterVerificationGasLimit }
        : {}),
      ...(gas.paymasterPostOpGasLimit !== undefined
        ? { paymasterPostOpGasLimit: gas.paymasterPostOpGasLimit }
        : {}),
    };

    if (paymaster) {
      const data = await paymaster.getPaymasterData(op);
      op = {
        ...op,
        paymaster: data.paymaster,
        paymasterData: data.paymasterData,
        ...(data.paymasterVerificationGasLimit !== undefined
          ? {
              paymasterVerificationGasLimit: data.paymasterVerificationGasLimit,
            }
          : {}),
        ...(data.paymasterPostOpGasLimit !== undefined
          ? { paymasterPostOpGasLimit: data.paymasterPostOpGasLimit }
          : {}),
      };
    }

    // Gas floors: on-chain verification must not be underfunded by estimates.
    if (opts.gasFloors) {
      const floors = opts.gasFloors;
      op = {
        ...op,
        ...(floors.verificationGasLimit !== undefined &&
        op.verificationGasLimit < floors.verificationGasLimit
          ? { verificationGasLimit: floors.verificationGasLimit }
          : {}),
        ...(floors.preVerificationGas !== undefined &&
        op.preVerificationGas < floors.preVerificationGas
          ? { preVerificationGas: floors.preVerificationGas }
          : {}),
        ...(floors.callGasLimit !== undefined && op.callGasLimit < floors.callGasLimit
          ? { callGasLimit: floors.callGasLimit }
          : {}),
      };
    }

    // Sign the userOpHash (covers entryPoint + chainId + all fields except signature).
    const hash = getUserOpHash(op, entryPoint, BigInt(opts.chainId));
    const signature = await signDigest(opts.owner, owner, hash, opts.ownerSignatureFormat ?? "rsv65");
    return { ...op, signature };
  }

  async function waitForReceipt(userOpHash: string): Promise<string> {
    const client = await requireBundler();
    const timeout = opts.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS;
    const poll = opts.receiptPollMs ?? DEFAULT_RECEIPT_POLL_MS;
    const deadline = Date.now() + timeout;
    for (;;) {
      const receipt = await client.getUserOperationReceipt(userOpHash);
      if (receipt) {
        if (!receipt.success) {
          throw new ProtocolError(
            ErrorCodes.InternalError,
            `user operation failed: ${userOpHash}`,
          );
        }
        return receipt.receipt.transactionHash;
      }
      if (Date.now() > deadline) {
        throw new ProtocolError(
          ErrorCodes.Timeout,
          `user operation receipt timed out: ${userOpHash}`,
        );
      }
      await new Promise((r) => setTimeout(r, poll));
    }
  }

  return async (req: WalletRequest): Promise<unknown> => {
    switch (req.kind) {
      case "getAccounts":
        return [opts.account.address];

      case "executionPermission": {
        if (req.address.toLowerCase() !== opts.account.address.toLowerCase()) {
          throw new ProtocolError(ErrorCodes.Unauthorized, "permission request is for a different account");
        }
        if (req.chainId !== opts.chainId) {
          throw new ProtocolError(ErrorCodes.ChainDisconnected, "permission request is for a different chain");
        }
        if (opts.executionPermission) return opts.executionPermission(req);
        if (req.method === "wallet_getSupportedExecutionPermissions") return {};
        if (req.method === "wallet_getGrantedExecutionPermissions") return [];
        throw new ProtocolError(ErrorCodes.UnsupportedMethod, "account cannot issue or revoke execution permissions");
      }

      case "sendTransaction": {
        const tx = req.tx;
        const client = await requireBundler();
        const op = await buildOp(tx, req.address);
        const opHash = await client.sendUserOperation(op);
        return waitForReceipt(opHash);
      }

      // ERC-1271 smart-account signing: the account's isValidSignature
      // checks the owner's BARE signature over the raw digest (EIP-191 for
      // personal_sign, EIP-712 for typed data) — NOT the owner's
      // prefix-wrapping signMessage/signTypedData. This is what makes
      // smart-wallet signatures verify on-chain (utils/auth's AuthCore and
      // every 1271 account consume exactly this shape).
      case "signMessage": {
        const owner = await ownerAddress();
        const format = opts.ownerSignatureFormat ?? "rsv65";
        // personal_sign semantics: 0x-prefixed messages are hex DATA, not
        // text — decode before hashing (ethers' hashMessage(string) treats
        // strings as literal UTF-8, the classic mismatch).
        const msg = req.message;
        return signDigest(
          opts.owner,
          owner,
          hashMessage(isHexString(msg) ? getBytes(msg) : msg),
          format,
        );
      }
      case "signTypedData": {
        const owner = await ownerAddress();
        const format = opts.ownerSignatureFormat ?? "rsv65";
        const digest = TypedDataEncoder.hash(
          req.typedData.domain,
          req.typedData.types,
          req.typedData.message,
        );
        return signDigest(opts.owner, owner, digest, format);
      }

      // T-8.8 wallitify signature API: minting a signature IS producing the
      // owner signature over the digest (the smart account's verification
      // scheme defines the signature format — scheme must match).
      case "mintSignature": {
        const owner = await ownerAddress();
        const format = opts.ownerSignatureFormat ?? "rsv65";
        const expected =
          format === "raw" ? "slh-dsa-sha2-128s" : "ecdsa-secp256k1";
        if (req.scheme !== expected) {
          throw new ProtocolError(
            ErrorCodes.InvalidParams,
            `scheme ${req.scheme} unsupported by this account (needs ${expected})`,
          );
        }
        return signDigest(opts.owner, owner, req.digest, format);
      }

      case "switchChain":
        if (req.chainId === opts.chainId) return null;
        throw new ProtocolError(
          ErrorCodes.ChainDisconnected,
          `unsupported chain: ${req.chainId}`,
        );

      case "custom":
        if (req.method === "eth_sendUserOperation") {
          const client = await requireBundler();
          const [opJson] =
            (req.params as [Record<string, unknown>] | undefined) ?? [];
          if (!opJson)
            throw new ProtocolError(
              ErrorCodes.InvalidParams,
              "eth_sendUserOperation: [userOp]",
            );
          return client.sendUserOperation(opFromJson(opJson));
        }
        throw new ProtocolError(
          ErrorCodes.UnsupportedMethod,
          `unsupported method: ${req.method}`,
        );
    }
  };
}

/** Parse an unpacked UserOperation JSON (as dapps send it) into the internal shape. */
function opFromJson(json: Record<string, unknown>): UserOperation {
  const str = (k: string): string | undefined => {
    const v = json[k];
    return typeof v === "string" ? v : undefined;
  };
  const num = (k: string): bigint => {
    const v = json[k];
    if (typeof v === "string") return BigInt(v);
    if (typeof v === "number" || typeof v === "bigint") return BigInt(v);
    return 0n;
  };
  const sender = str("sender");
  if (!sender)
    throw new ProtocolError(
      ErrorCodes.InvalidParams,
      "userOp.sender is required",
    );
  return userOp({
    sender,
    nonce: num("nonce"),
    callData: str("callData") ?? "0x",
    callGasLimit: num("callGasLimit"),
    verificationGasLimit: num("verificationGasLimit"),
    preVerificationGas: num("preVerificationGas"),
    maxFeePerGas: num("maxFeePerGas"),
    maxPriorityFeePerGas: num("maxPriorityFeePerGas"),
    signature: str("signature") ?? "0x",
    ...(str("factory")
      ? { factory: str("factory")!, factoryData: str("factoryData") ?? "0x" }
      : {}),
    ...(str("paymaster")
      ? {
          paymaster: str("paymaster")!,
          paymasterData: str("paymasterData") ?? "0x",
          paymasterVerificationGasLimit: num("paymasterVerificationGasLimit"),
          paymasterPostOpGasLimit: num("paymasterPostOpGasLimit"),
        }
      : {}),
  });
}
