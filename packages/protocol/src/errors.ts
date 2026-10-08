/**
 * Error codes: EIP-1193 provider errors and EIP-1474 JSON-RPC errors.
 * See docs/WALLET_API.md for the normative table.
 */
export const ErrorCodes = {
  /** EIP-1193: user rejected the request. */
  UserRejectedRequest: 4001,
  /** EIP-1193: method not authorized for this origin/account. */
  Unauthorized: 4100,
  /** EIP-1193: wallet/provider does not support the method. */
  UnsupportedMethod: 4200,
  /** EIP-1193: wallet is disconnected. */
  Disconnected: 4900,
  /** EIP-1193: not connected to the requested chain. */
  ChainDisconnected: 4901,
  /** EIP-1474: malformed request. */
  InvalidRequest: -32600,
  /** EIP-1474: method does not exist. */
  MethodNotFound: -32601,
  /** EIP-1474: invalid params. */
  InvalidParams: -32602,
  /** EIP-1474: internal error. */
  InternalError: -32603,
  /** Wallitify: request timed out waiting on wallet/approval. */
  Timeout: -32001,
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export class ProtocolError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }

  static userRejected(message = "User rejected the request"): ProtocolError {
    return new ProtocolError(ErrorCodes.UserRejectedRequest, message);
  }

  toJSON(): { code: number; message: string; data?: unknown } {
    return this.data !== undefined
      ? { code: this.code, message: this.message, data: this.data }
      : { code: this.code, message: this.message };
  }
}
