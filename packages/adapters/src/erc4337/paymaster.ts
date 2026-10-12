/**
 * ERC-7677 paymaster JSON-RPC client.
 */
import { hexQuantity, type UserOperation } from "./userop.js";
import { toUserOperationJson } from "./bundler.js";
import { BundlerError } from "./bundler.js";

/** Stub returned for gas estimation (pm_getPaymasterStubData). */
export interface PaymasterStubData {
  paymaster: string;
  paymasterData: string;
  paymasterVerificationGasLimit?: bigint;
  paymasterPostOpGasLimit?: bigint;
  /** When true the paymaster fully sponsors gas. */
  isFinal?: boolean;
}

/** Final values for the signed op (pm_getPaymasterData). */
export interface PaymasterData {
  paymaster: string;
  paymasterData: string;
  paymasterVerificationGasLimit?: bigint;
  paymasterPostOpGasLimit?: bigint;
}

export interface PaymasterClientOptions {
  url: string;
  entryPoint: string;
  chainId: number;
  /** App-defined context object passed through to the paymaster service. */
  context?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}

export interface PaymasterClient {
  getPaymasterStubData(op: UserOperation): Promise<PaymasterStubData>;
  getPaymasterData(op: UserOperation): Promise<PaymasterData>;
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

interface RawPaymasterResult {
  paymaster: string;
  paymasterData: string;
  paymasterVerificationGasLimit?: string;
  paymasterPostOpGasLimit?: string;
  isFinal?: boolean;
}

function parsePaymasterResult(raw: RawPaymasterResult): PaymasterStubData {
  return {
    paymaster: raw.paymaster,
    paymasterData: raw.paymasterData,
    ...(raw.paymasterVerificationGasLimit !== undefined
      ? {
          paymasterVerificationGasLimit: BigInt(
            raw.paymasterVerificationGasLimit,
          ),
        }
      : {}),
    ...(raw.paymasterPostOpGasLimit !== undefined
      ? { paymasterPostOpGasLimit: BigInt(raw.paymasterPostOpGasLimit) }
      : {}),
    ...(raw.isFinal !== undefined ? { isFinal: raw.isFinal } : {}),
  };
}

export function createPaymasterClient(
  opts: PaymasterClientOptions,
): PaymasterClient {
  const fetcher = opts.fetchImpl ?? fetch;
  const params = (op: UserOperation): unknown[] => [
    toUserOperationJson(op),
    opts.entryPoint,
    hexQuantity(opts.chainId),
    opts.context ?? {},
  ];
  return {
    getPaymasterStubData: (op) =>
      jsonRpc<RawPaymasterResult>(
        fetcher,
        opts.url,
        "pm_getPaymasterStubData",
        params(op),
      ).then(parsePaymasterResult),
    getPaymasterData: (op) =>
      jsonRpc<RawPaymasterResult>(
        fetcher,
        opts.url,
        "pm_getPaymasterData",
        params(op),
      ).then(parsePaymasterResult),
  };
}
