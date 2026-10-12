/** Minimal JSON-RPC client honoring the configured global RPC URL + fallbacks. */

export interface RpcClient {
  call<T = unknown>(method: string, params?: unknown[]): Promise<T>;
  /** Currently active endpoint URL. */
  currentUrl(): string;
}

export interface RpcClientOptions {
  urls: string[];
  /** Injected fetch for tests. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

let rpcId = 0;

export function createRpcClient(opts: RpcClientOptions): RpcClient {
  const fetcher = opts.fetchImpl ?? fetch;
  const timeout = opts.timeoutMs ?? 15_000;
  let activeIndex = 0;

  function urls(): string[] {
    return opts.urls.length > 0 ? opts.urls : ["https://eth.llamarpc.com"];
  }

  async function call<T>(method: string, params: unknown[] = []): Promise<T> {
    const all = urls();
    let lastError: unknown = null;

    for (let attempt = 0; attempt < all.length; attempt++) {
      const idx = (activeIndex + attempt) % all.length;
      const url = all[idx]!;
      try {
        const result = await callOnce<T>(url, method, params);
        activeIndex = idx; // stick to the working endpoint
        return result;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("All RPC endpoints failed");
  }

  async function callOnce<T>(
    url: string,
    method: string,
    params: unknown[],
  ): Promise<T> {
    rpcId += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
        signal: controller.signal,
      });
      if (!res.ok) throw new RpcError(res.status, `RPC HTTP ${res.status}`);
      const body = (await res.json()) as {
        result?: unknown;
        error?: { code: number; message: string; data?: unknown };
      };
      if (body.error)
        throw new RpcError(
          body.error.code,
          body.error.message,
          body.error.data,
        );
      return body.result as T;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    call,
    currentUrl: () => urls()[activeIndex]!,
  };
}
