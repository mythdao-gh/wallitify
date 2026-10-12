/**
 * EIP-7769 bundler JSON-RPC client. Thin, injectable-fetch wrapper.
 */
import { hexQuantity, type UserOperation } from "./userop.js";

/** Serialized UserOperation for EIP-7769 RPC calls (unpacked, hex quantities). */
export interface UserOperationJson {
  sender: string;
  nonce: string;
  factory?: string;
  factoryData?: string;
  callData: string;
  callGasLimit: string;
  verificationGasLimit: string;
  preVerificationGas: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  paymaster?: string;
  paymasterVerificationGasLimit?: string;
  paymasterPostOpGasLimit?: string;
  paymasterData?: string;
  signature: string;
}

export function toUserOperationJson(op: UserOperation): UserOperationJson {
  const json: UserOperationJson = {
    sender: op.sender,
    nonce: hexQuantity(op.nonce),
    callData: op.callData,
    callGasLimit: hexQuantity(op.callGasLimit),
    verificationGasLimit: hexQuantity(op.verificationGasLimit),
    preVerificationGas: hexQuantity(op.preVerificationGas),
    maxFeePerGas: hexQuantity(op.maxFeePerGas),
    maxPriorityFeePerGas: hexQuantity(op.maxPriorityFeePerGas),
    signature: op.signature,
  };
  if (op.factory) {
    json.factory = op.factory;
    if (op.factoryData && op.factoryData !== "0x")
      json.factoryData = op.factoryData;
  }
  if (op.paymaster) {
    json.paymaster = op.paymaster;
    json.paymasterVerificationGasLimit = hexQuantity(
      op.paymasterVerificationGasLimit,
    );
    json.paymasterPostOpGasLimit = hexQuantity(op.paymasterPostOpGasLimit);
    if (op.paymasterData) json.paymasterData = op.paymasterData;
  }
  return json;
}

export interface GasEstimate {
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  paymasterVerificationGasLimit?: bigint;
  paymasterPostOpGasLimit?: bigint;
}

export interface UserOperationReceiptResult {
  userOpHash: string;
  entryPoint: string;
  sender: string;
  nonce: string;
  paymaster?: string;
  actualGasCost: string;
  actualGasUsed: string;
  success: boolean;
  receipt: {
    transactionHash: string;
    blockNumber: string;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

export class BundlerError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "BundlerError";
    this.code = code;
  }
}

let rpcId = 0;

async function jsonRpc<T>(
  fetcher: typeof fetch,
  url: string,
  method: string,
  params: unknown[],
): Promise<T> {
  rpcId += 1;
  const res = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
  });
  if (!res.ok)
    throw new BundlerError(res.status, `${method}: HTTP ${res.status}`);
  const body = (await res.json()) as {
    result?: unknown;
    error?: { code: number; message: string };
  };
  if (body.error) throw new BundlerError(body.error.code, body.error.message);
  return body.result as T;
}

export interface BundlerClientOptions {
  url: string;
  entryPoint: string;
  fetchImpl?: typeof fetch;
}

export interface BundlerClient {
  estimateUserOperationGas(op: UserOperation): Promise<GasEstimate>;
  sendUserOperation(op: UserOperation): Promise<string>;
  getUserOperationReceipt(
    userOpHash: string,
  ): Promise<UserOperationReceiptResult | null>;
  supportedEntryPoints(): Promise<string[]>;
}

export function createBundlerClient(opts: BundlerClientOptions): BundlerClient {
  const fetcher = opts.fetchImpl ?? fetch;
  return {
    estimateUserOperationGas: (op) =>
      jsonRpc<Record<string, string>>(
        fetcher,
        opts.url,
        "eth_estimateUserOperationGas",
        [toUserOperationJson(op), opts.entryPoint],
      ).then((r) => ({
        callGasLimit: BigInt(r["callGasLimit"]!),
        verificationGasLimit: BigInt(r["verificationGasLimit"]!),
        preVerificationGas: BigInt(r["preVerificationGas"]!),
        ...(r["paymasterVerificationGasLimit"] !== undefined
          ? {
              paymasterVerificationGasLimit: BigInt(
                r["paymasterVerificationGasLimit"],
              ),
            }
          : {}),
        ...(r["paymasterPostOpGasLimit"] !== undefined
          ? { paymasterPostOpGasLimit: BigInt(r["paymasterPostOpGasLimit"]) }
          : {}),
      })),
    sendUserOperation: (op) =>
      jsonRpc<string>(fetcher, opts.url, "eth_sendUserOperation", [
        toUserOperationJson(op),
        opts.entryPoint,
      ]),
    getUserOperationReceipt: (userOpHash) =>
      jsonRpc<UserOperationReceiptResult | null>(
        fetcher,
        opts.url,
        "eth_getUserOperationReceipt",
        [userOpHash],
      ),
    supportedEntryPoints: () =>
      jsonRpc<string[]>(fetcher, opts.url, "eth_supportedEntryPoints", []),
  };
}
