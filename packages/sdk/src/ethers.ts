/**
 * ethers v6 adapters for the Wallitify session.
 *
 * A wallet can expose its accounts to dapps as standard ethers objects:
 *   - `toEip1193(session)`       — EIP-1193 provider backed by the session
 *   - `getProvider(session)`     — ethers.BrowserProvider over that
 *   - `getSigner(session, addr)` — ethers.Signer that routes signing through
 *                                  the wallet's registered handler
 *
 * ethers stays a client-side convenience; the wire protocol never changes.
 */
import {
  AbstractSigner,
  BrowserProvider,
  JsonRpcProvider,
  type Eip1193Provider,
  type Provider,
  type Signer,
  type TransactionRequest,
  type TransactionResponse,
  type TypedDataDomain,
  type TypedDataField,
} from "ethers";
import type { WalletRequest } from "@mythdao/wallet-protocol";
import { ErrorCodes, ProtocolError } from "@mythdao/wallet-protocol";

/** Minimal request fn extracted from a live session. */
export type SessionRequest = (req: WalletRequest) => Promise<unknown>;

/**
 * Build a SessionRequest from a session port by sending requests over the
 * session's own port. NOTE: in practice wallets keep their handler and call
 * it directly; this helper exists for userscripts that only hold the port.
 */
export function requestOverPort(
  port: MessagePort,
  timeoutMs = 60_000,
): SessionRequest {
  let seq = 0;
  const pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: unknown) => void }
  >();

  port.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as {
      id?: unknown;
      result?: unknown;
      error?: { code: number; message: string };
    } | null;
    if (!data || typeof data.id !== "string") return;
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    if (data.error)
      p.reject(new ProtocolError(data.error.code, data.error.message));
    else p.resolve(data.result);
  });

  return (req) => {
    seq += 1;
    const id = req.id || `sdk:${Date.now().toString(36)}:${seq}`;
    const withId = { ...req, id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new ProtocolError(ErrorCodes.Timeout, "Session request timed out"),
        );
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      port.postMessage(withId);
    });
  };
}

/** Adapt a SessionRequest into an EIP-1193 provider object. */
export function toEip1193(request: SessionRequest): Eip1193Provider {
  return {
    async request(args: {
      method: string;
      params?: unknown;
    }): Promise<unknown> {
      const { method, params } = args;
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return request({ id: "", kind: "getAccounts" });
        case "personal_sign": {
          const [message, address] = (params as [string, string]) ?? [];
          return request({ id: "", kind: "signMessage", address, message });
        }
        case "eth_signTypedData_v4": {
          const [address, typedData] = (params as [string, unknown]) ?? [];
          return request({
            id: "",
            kind: "signTypedData",
            address,
            typedData: typedData as never,
          });
        }
        case "eth_sendTransaction": {
          const [tx] =
            (params as [Record<string, unknown> & { from?: string }]) ?? [];
          const { from, ...rest } = tx ?? {};
          if (!from)
            throw new ProtocolError(
              ErrorCodes.InvalidParams,
              "tx.from is required",
            );
          return request({
            id: "",
            kind: "sendTransaction",
            address: from,
            tx: rest as never,
          });
        }
        default:
          return request({ id: "", kind: "custom", method, params });
      }
    },
  };
}

/** ethers.BrowserProvider over the session's EIP-1193 adapter. */
export function getProvider(request: SessionRequest): BrowserProvider {
  return new BrowserProvider(toEip1193(request));
}

/**
 * A Signer that routes all signing through the session — custody never
 * leaves the wallet; ethers only builds the payloads.
 */
export class WallitifySigner extends AbstractSigner {
  readonly address: string;
  private readonly request: SessionRequest;

  constructor(
    address: string,
    request: SessionRequest,
    provider?: Provider | null,
  ) {
    super(provider ?? null);
    this.address = address;
    this.request = request;
  }

  override async getAddress(): Promise<string> {
    return this.address;
  }

  override connect(provider: Provider | null): Signer {
    return new WallitifySigner(this.address, this.request, provider);
  }

  override async signMessage(message: string | Uint8Array): Promise<string> {
    const msg =
      typeof message === "string" ? message : new TextDecoder().decode(message);
    return (await this.request({
      id: "",
      kind: "signMessage",
      address: this.address,
      message: msg,
    })) as string;
  }

  override async signTypedData(
    domain: TypedDataDomain,
    types: Record<string, TypedDataField[]>,
    value: Record<string, unknown>,
  ): Promise<string> {
    // EIP-712: remove the EIP712Domain entry from types (ethers convention).
    const { EIP712Domain: _drop, ...restTypes } = types as Record<
      string,
      TypedDataField[]
    >;
    const primaryType = Object.keys(restTypes)[0];
    if (!primaryType)
      throw new ProtocolError(
        ErrorCodes.InvalidParams,
        "typed data has no types",
      );
    return (await this.request({
      id: "",
      kind: "signTypedData",
      address: this.address,
      typedData: {
        domain: domain as never,
        types: restTypes,
        primaryType,
        message: value,
      },
    })) as string;
  }

  override async signTransaction(tx: TransactionRequest): Promise<string> {
    return (await this.request({
      id: "",
      kind: "custom",
      method: "eth_signTransaction",
      params: [tx],
    })) as string;
  }

  override async sendTransaction(
    tx: TransactionRequest,
  ): Promise<TransactionResponse> {
    const hash = (await this.request({
      id: "",
      kind: "sendTransaction",
      address: this.address,
      tx: tx as never,
    })) as string;
    const provider = this.provider;
    if (!provider)
      throw new ProtocolError(
        ErrorCodes.InternalError,
        "signer has no provider for tx polling",
      );
    const response = await provider.getTransaction(hash);
    if (!response)
      throw new ProtocolError(
        ErrorCodes.InternalError,
        `tx ${hash} not found after broadcast`,
      );
    return response;
  }
}

/** Convenience: signer for an address, backed by the session request fn. */
export function getSigner(
  request: SessionRequest,
  address: string,
  provider?: Provider | null,
): WallitifySigner {
  return new WallitifySigner(address, request, provider ?? null);
}

/** Read-only provider pointed at the configured global RPC URL. */
export function globalRpcProvider(rpcUrl: string): JsonRpcProvider {
  return new JsonRpcProvider(rpcUrl);
}
