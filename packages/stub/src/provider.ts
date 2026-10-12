/**
 * Injected provider shell (EIP-1193 shape).
 *
 * This is a thin forwarding shell ONLY. It owns a MessageChannel whose other
 * end is transferred to the content script, which bridges it to the
 * background aggregator. No wallet logic, no permissions, no accounts are
 * known here — every method is a round-trip.
 */

export interface DappRequest {
  id: string;
  method: string;
  params?: unknown;
}

export interface DappResponse {
  id: string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface DappEvent {
  type: string;
  [key: string]: unknown;
}

type Listener = (...args: unknown[]) => void;

let reqCounter = 0;
function nextReqId(): string {
  reqCounter += 1;
  return `dapp:${Date.now().toString(36)}:${reqCounter}`;
}

export class InjectedProvider {
  readonly isWallitify = true as const;

  private readonly port: MessagePort;
  private readonly pending = new Map<
    string,
    {
      resolve: (v: unknown) => void;
      reject: (e: unknown) => void;
    }
  >();
  private readonly listeners = new Map<string, Set<Listener>>();
  private destroyed = false;

  constructor(port: MessagePort) {
    this.port = port;
    this.port.onmessage = (event: MessageEvent) =>
      this.handleMessage(event.data);
    this.port.start();
  }

  /** EIP-1193 request(). */
  request(args: { method: string; params?: unknown }): Promise<unknown> {
    if (this.destroyed) {
      return Promise.reject(new Error("Provider disconnected"));
    }
    if (!args || typeof args.method !== "string") {
      return Promise.reject(new Error("Invalid request: method is required"));
    }
    const id = nextReqId();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const msg: DappRequest = { id, method: args.method };
      if (args.params !== undefined) msg.params = args.params;
      this.port.postMessage(msg);
    });
  }

  on(event: string, listener: Listener): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  removeListener(event: string, listener: Listener): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  /** Test/destroy hook. */
  destroy(): void {
    this.destroyed = true;
    for (const [, p] of this.pending)
      p.reject(new Error("Provider disconnected"));
    this.pending.clear();
    this.port.close();
  }

  private handleMessage(data: unknown): void {
    if (!data || typeof data !== "object") return;
    const msg = data as { id?: unknown; type?: unknown };

    // Response: correlated by id.
    if (typeof msg.id === "string") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      const res = data as DappResponse;
      if (res.error) {
        const err = Object.assign(new Error(res.error.message), {
          code: res.error.code,
          data: res.error.data,
        });
        pending.reject(err);
      } else {
        pending.resolve(res.result);
      }
      return;
    }

    // Event: broadcast by type.
    if (typeof msg.type === "string") {
      const evt = data as DappEvent;
      const set = this.listeners.get(evt.type);
      if (!set) return;
      const payload = eventPayload(evt);
      for (const l of [...set]) {
        try {
          l(payload);
        } catch {
          // listener errors must not break the port pump
        }
      }
    }
  }
}

/** Named domain type for payloads delivered to EIP-1193 event listeners. */
export type ProviderEventPayload =
  | readonly string[]
  | string
  | { chainId: string }
  | { code: number; message: string }
  | Record<string, unknown>
  | null;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function stringArray(v: unknown): readonly string[] {
  return Array.isArray(v)
    ? v.filter((a): a is string => typeof a === "string")
    : [];
}

function asString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function asChainInfo(v: unknown): { chainId: string } | null {
  return isRecord(v) && typeof v["chainId"] === "string"
    ? { chainId: v["chainId"] }
    : null;
}

function asCodedError(v: unknown): { code: number; message: string } | null {
  return isRecord(v) &&
    typeof v["code"] === "number" &&
    typeof v["message"] === "string"
    ? { code: v["code"], message: v["message"] }
    : null;
}

function asMessagePayload(v: unknown): Record<string, unknown> {
  return isRecord(v) ? v : { value: v };
}

const PAYLOAD_PARSERS: Record<string, (v: unknown) => ProviderEventPayload> = {
  accountsChanged: stringArray,
  chainChanged: asString,
  connect: asChainInfo,
  disconnect: asCodedError,
  message: asMessagePayload,
};

/**
 * Extract the EIP-1193-conventional payload from an event envelope,
 * parsing/validating at this boundary.
 */
function eventPayload(evt: DappEvent): ProviderEventPayload {
  const parser = PAYLOAD_PARSERS[evt.type];
  if (parser)
    return parser(
      evt[evt.type === "message" ? "message" : payloadKey(evt.type)],
    );
  return isRecord(evt) ? evt : null;
}

function payloadKey(type: string): string {
  switch (type) {
    case "accountsChanged":
      return "accounts";
    case "chainChanged":
      return "chainId";
    case "connect":
      return "info";
    case "disconnect":
      return "error";
    default:
      return type;
  }
}
