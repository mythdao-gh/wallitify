/**
 * Wallet-side session: wraps the MessagePort handed over by the stub and
 * dispatches WalletRequests to the wallet's handler.
 */
import {
  WalletRequestSchema,
  WalletEventSchema,
  ProtocolError,
  ErrorCodes,
  type WalletRequest,
  type WalletResponse,
  type WalletEvent,
} from "@mythdao/wallet-protocol";

export type WalletHandler = (req: WalletRequest) => Promise<unknown>;

export interface SessionOptions {
  /** Reverse events (permission revoked, chain changed, disconnect). */
  onEvent?: (event: WalletEvent) => void;
}

export interface Session {
  /** Tear down: stop listening and close the port. */
  close(): void;
  /** The raw port, for advanced use. */
  readonly port: MessagePort;
}

/**
 * Attach a handler to a wallitify session port. The SDK validates every
 * inbound request against the protocol schema before invoking the handler,
 * and serializes results/errors back as WalletResponses.
 */
export function serveSession(
  port: MessagePort,
  handler: WalletHandler,
  opts: SessionOptions = {},
): Session {
  port.onmessage = (event: MessageEvent) => {
    void dispatch(port, handler, event.data).catch((err: unknown) => {
      console.error("[wallitify-sdk] dispatch error", err);
    });
    // Reverse port hand-off arrives as a message carrying a port.
    const maybePorts = event.ports;
    if (maybePorts && maybePorts.length > 0 && opts.onEvent) {
      const reverse = maybePorts[0]!;
      reverse.onmessage = (e: MessageEvent) => {
        const parsed = WalletEventSchema.safeParse(e.data);
        if (parsed.success) opts.onEvent?.(parsed.data);
      };
      reverse.start();
    }
  };
  port.start();
  return {
    port,
    close() {
      try {
        port.close();
      } catch {
        // already closed
      }
    },
  };
}

async function dispatch(
  port: MessagePort,
  handler: WalletHandler,
  data: unknown,
): Promise<void> {
  const parsed = WalletRequestSchema.safeParse(data);
  if (!parsed.success) {
    // Not a wallet request (could be a control message); ignore silently.
    return;
  }
  const req = parsed.data;
  let response: WalletResponse;
  try {
    const result = await handler(req);
    response = { id: req.id, result };
  } catch (err) {
    if (err instanceof ProtocolError) {
      response = { id: req.id, error: err.toJSON() };
    } else if (err instanceof Error) {
      response = {
        id: req.id,
        error: { code: "code" in err && typeof err.code === "number" ? err.code : ErrorCodes.InternalError, message: err.message },
      };
    } else {
      response = {
        id: req.id,
        error: {
          code: ErrorCodes.InternalError,
          message: "Unknown wallet error",
        },
      };
    }
  }
  port.postMessage(response);
}
