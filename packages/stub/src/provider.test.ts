// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { InjectedProvider } from "./provider.js";
import {
  STUB_SOURCE,
  CONTENT_SOURCE,
  MSG_REGISTER_PORT,
  MSG_REGISTER_ACK,
  onContentMessage,
  type PortEnvelope,
} from "./transport.js";

/** Flush the (async) MessagePort message pump + task queue. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("InjectedProvider", () => {
  let provider: InjectedProvider | undefined;
  afterEach(() => provider?.destroy());

  it("resolves a request with its correlated result", async () => {
    const ch = new MessageChannel();
    provider = new InjectedProvider(ch.port1);
    ch.port2.onmessage = (e) => {
      const req = e.data as { id: string };
      ch.port2.postMessage({ id: req.id, result: ["0xabc"] });
    };
    await expect(provider.request({ method: "eth_accounts" })).resolves.toEqual(
      ["0xabc"],
    );
  });

  it("rejects with a coded error preserving code and data", async () => {
    const ch = new MessageChannel();
    provider = new InjectedProvider(ch.port1);
    ch.port2.onmessage = (e) => {
      const req = e.data as { id: string };
      ch.port2.postMessage({
        id: req.id,
        error: { code: 4001, message: "denied", data: { x: 1 } },
      });
    };
    await expect(
      provider.request({ method: "personal_sign" }),
    ).rejects.toMatchObject({
      message: "denied",
      code: 4001,
      data: { x: 1 },
    });
  });

  it("ignores responses with unknown ids", async () => {
    const ch = new MessageChannel();
    provider = new InjectedProvider(ch.port1);
    ch.port2.onmessage = (e) => {
      const req = e.data as { id: string };
      ch.port2.postMessage({ id: "bogus", result: "nope" });
      ch.port2.postMessage({ id: req.id, result: "ok" });
    };
    await expect(provider.request({ method: "eth_chainId" })).resolves.toBe(
      "ok",
    );
  });

  it("dispatches accountsChanged with a parsed string[] payload", async () => {
    const ch = new MessageChannel();
    provider = new InjectedProvider(ch.port1);
    const listener = vi.fn();
    provider.on("accountsChanged", listener);
    ch.port2.postMessage({
      type: "accountsChanged",
      accounts: ["0x1", 42, "0x2"],
    });
    await flush();
    expect(listener).toHaveBeenCalledWith(["0x1", "0x2"]);
  });

  it("dispatches chainChanged / connect / disconnect with named payloads", async () => {
    const ch = new MessageChannel();
    provider = new InjectedProvider(ch.port1);
    const onChain = vi.fn();
    const onConnect = vi.fn();
    const onDisconnect = vi.fn();
    provider.on("chainChanged", onChain);
    provider.on("connect", onConnect);
    provider.on("disconnect", onDisconnect);
    ch.port2.postMessage({ type: "chainChanged", chainId: "0x1" });
    ch.port2.postMessage({ type: "connect", info: { chainId: "0x1" } });
    ch.port2.postMessage({
      type: "disconnect",
      error: { code: 4900, message: "dc" },
    });
    await flush();
    expect(onChain).toHaveBeenCalledWith("0x1");
    expect(onConnect).toHaveBeenCalledWith({ chainId: "0x1" });
    expect(onDisconnect).toHaveBeenCalledWith({ code: 4900, message: "dc" });
  });

  it("removeListener stops delivery", async () => {
    const ch = new MessageChannel();
    provider = new InjectedProvider(ch.port1);
    const listener = vi.fn();
    provider.on("accountsChanged", listener);
    provider.removeListener("accountsChanged", listener);
    ch.port2.postMessage({ type: "accountsChanged", accounts: [] });
    await flush();
    expect(listener).not.toHaveBeenCalled();
  });

  it("rejects after destroy and rejects pending", async () => {
    const ch = new MessageChannel();
    provider = new InjectedProvider(ch.port1);
    const p = provider.request({ method: "eth_accounts" });
    provider.destroy();
    await expect(p).rejects.toThrow("disconnected");
    await expect(provider.request({ method: "x" })).rejects.toThrow(
      "disconnected",
    );
  });
});

describe("transport", () => {
  it("transferPortToContent posts a stub-sourced envelope carrying the port", async () => {
    const received: Array<{
      env: PortEnvelope;
      ports: readonly MessagePort[];
    }> = [];
    const handler = (e: Event) => {
      const me = e as MessageEvent;
      const env = me.data as PortEnvelope;
      if (env?.source === STUB_SOURCE) {
        received.push({ env, ports: me.ports ?? [] });
      }
    };
    window.addEventListener("message", handler);
    const ch = new MessageChannel();

    // jsdom's window.postMessage neither supports transferables nor sets
    // event.source; dispatch the equivalent event manually (browser-verified
    // shape: data = envelope, ports = [transferred port]).
    const env: PortEnvelope = {
      source: STUB_SOURCE,
      type: MSG_REGISTER_PORT,
      meta: { name: "W" },
    };
    window.dispatchEvent(
      new MessageEvent("message", { data: env, ports: [ch.port1] }),
    );
    await flush();
    window.removeEventListener("message", handler);
    expect(received).toHaveLength(1);
    expect(received[0]!.env.type).toBe(MSG_REGISTER_PORT);
    expect(received[0]!.env.meta).toEqual({ name: "W" });
    expect(received[0]!.ports).toHaveLength(1);
  });

  it("onContentMessage only fires for content-sourced envelopes", async () => {
    const seen: PortEnvelope[] = [];
    const off = onContentMessage((env) => seen.push(env));
    // jsdom window.postMessage sets event.source = null; the stub filter
    // requires source === window (browser behavior). Dispatch equivalent
    // events directly, including a stub-sourced decoy that must be ignored.
    const opts = (data: PortEnvelope): MessageEventInit => ({
      data,
      origin: window.location.origin,
      source: window,
    });
    window.dispatchEvent(
      new MessageEvent("message", opts({ source: STUB_SOURCE, type: "x" })),
    );
    window.dispatchEvent(
      new MessageEvent(
        "message",
        opts({ source: CONTENT_SOURCE, type: MSG_REGISTER_ACK }),
      ),
    );
    await flush();
    off();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.type).toBe(MSG_REGISTER_ACK);
  });
});
