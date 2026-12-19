// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { serveSession } from "./session.js";
import {
  toEip1193,
  requestOverPort,
  WallitifySigner,
  type SessionRequest,
} from "./ethers.js";
import { registerWallet } from "./register.js";
import {
  ProtocolError,
  type WalletRequest,
  type WalletResponse,
} from "@mythdao/wallet-protocol";

/** Flush the async port pump. */
function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

describe("serveSession", () => {
  it("dispatches valid requests to the handler and posts results", async () => {
    const ch = new MessageChannel();
    const handler = vi.fn().mockResolvedValue(["0xabc"]);
    const session = serveSession(ch.port1, handler);

    const responses: WalletResponse[] = [];
    ch.port2.onmessage = (e) => responses.push(e.data as WalletResponse);
    ch.port2.postMessage({ id: "1", kind: "getAccounts" });
    await flush();

    expect(handler).toHaveBeenCalledWith({ id: "1", kind: "getAccounts" });
    expect(responses).toEqual([{ id: "1", result: ["0xabc"] }]);
    session.close();
  });

  it("maps ProtocolError to wire error codes", async () => {
    const ch = new MessageChannel();
    serveSession(ch.port1, () => Promise.reject(ProtocolError.userRejected()));
    const responses: WalletResponse[] = [];
    ch.port2.onmessage = (e) => responses.push(e.data as WalletResponse);
    ch.port2.postMessage({
      id: "2",
      kind: "signMessage",
      address: "0x1111111111111111111111111111111111111111",
      message: "m",
    });
    await flush();
    expect(responses[0]?.error?.code).toBe(4001);
  });

  it("maps generic errors to InternalError", async () => {
    const ch = new MessageChannel();
    serveSession(ch.port1, () => Promise.reject(new Error("boom")));
    const responses: WalletResponse[] = [];
    ch.port2.onmessage = (e) => responses.push(e.data as WalletResponse);
    ch.port2.postMessage({ id: "3", kind: "getAccounts" });
    await flush();
    expect(responses[0]?.error?.code).toBe(-32603);
  });

  it("ignores malformed messages", async () => {
    const ch = new MessageChannel();
    const handler = vi.fn();
    serveSession(ch.port1, handler);
    const responses: WalletResponse[] = [];
    ch.port2.onmessage = (e) => responses.push(e.data as WalletResponse);
    ch.port2.postMessage({ notARequest: true });
    await flush();
    expect(handler).not.toHaveBeenCalled();
    expect(responses).toHaveLength(0);
  });
});

describe("toEip1193", () => {
  const fake: SessionRequest = vi.fn(async (req: WalletRequest) => {
    if (req.kind === "getAccounts") return ["0xabc"];
    if (req.kind === "signMessage") return "0xsig";
    return null;
  });

  it("maps eth_accounts to getAccounts", async () => {
    const provider = toEip1193(fake);
    await expect(provider.request({ method: "eth_accounts" })).resolves.toEqual(
      ["0xabc"],
    );
    expect(fake).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "getAccounts" }),
    );
  });

  it("maps personal_sign to signMessage", async () => {
    const provider = toEip1193(fake);
    await expect(
      provider.request({ method: "personal_sign", params: ["hi", "0xabc"] }),
    ).resolves.toBe("0xsig");
    expect(fake).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "signMessage",
        address: "0xabc",
        message: "hi",
      }),
    );
  });

  it("passes unknown methods through as custom", async () => {
    const provider = toEip1193(fake);
    await provider.request({ method: "wallet_watchAsset", params: { x: 1 } });
    expect(fake).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "custom", method: "wallet_watchAsset" }),
    );
  });
});

describe("requestOverPort", () => {
  it("round-trips a request over the port", async () => {
    const ch = new MessageChannel();
    const request = requestOverPort(ch.port1);
    ch.port2.onmessage = (e) => {
      const req = e.data as WalletRequest;
      ch.port2.postMessage({ id: req.id, result: 42 });
    };
    await expect(request({ id: "", kind: "getAccounts" })).resolves.toBe(42);
  });

  it("rejects on error responses", async () => {
    const ch = new MessageChannel();
    const request = requestOverPort(ch.port1);
    ch.port2.onmessage = (e) => {
      const req = e.data as WalletRequest;
      ch.port2.postMessage({
        id: req.id,
        error: { code: 4001, message: "no" },
      });
    };
    await expect(
      request({ id: "", kind: "getAccounts" }),
    ).rejects.toMatchObject({ code: 4001 });
  });
});

describe("WallitifySigner", () => {
  it("signs messages through the session request fn", async () => {
    const request: SessionRequest = vi.fn(async () => "0xsignature");
    const signer = new WallitifySigner(
      "0x1111111111111111111111111111111111111111",
      request,
      null,
    );
    await expect(signer.getAddress()).resolves.toBe(
      "0x1111111111111111111111111111111111111111",
    );
    await expect(signer.signMessage("hello")).resolves.toBe("0xsignature");
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "signMessage", message: "hello" }),
    );
  });

  it("signTypedData strips EIP712Domain and picks primaryType", async () => {
    const request: SessionRequest = vi.fn(async () => "0xtyped");
    const signer = new WallitifySigner(
      "0x1111111111111111111111111111111111111111",
      request,
      null,
    );
    await signer.signTypedData(
      { name: "D" },
      { EIP712Domain: [], Mail: [{ name: "body", type: "string" }] },
      { body: "hi" },
    );
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "signTypedData",
        typedData: expect.objectContaining({ primaryType: "Mail" }),
      }),
    );
  });
});

describe("registerWallet", () => {
  it("registers against a fake stub and returns walletId", async () => {
    const ch = new MessageChannel();
    const fakeStub = {
      apiVersion: 1,
      register: vi.fn(() => ({
        port: ch.port1,
        ack: Promise.resolve({ walletId: "w-1" }),
        close: () => {},
      })),
    };
    // SAFETY: installing a fake stub on jsdom window for the test.
    (window as unknown as Record<string, unknown>)["wallitify"] = fakeStub;
    try {
      const { walletId } = await registerWallet({
        name: "Test Wallet",
        handler: async () => [],
      });
      expect(walletId).toBe("w-1");
      expect(fakeStub.register).toHaveBeenCalledWith({ name: "Test Wallet" });
    } finally {
      delete (window as unknown as Record<string, unknown>)["wallitify"];
    }
  });

  it("rejects when the stub never appears", async () => {
    await expect(
      registerWallet({ name: "X", handler: async () => [], timeoutMs: 100 }),
    ).rejects.toThrow("stub not found");
  });
});
