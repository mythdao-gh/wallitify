import { describe, expect, it, vi } from "vitest";
import { routeDappRequest, type RouterDeps } from "./router.js";
import { createRegistry } from "./registry.js";
import { memoryPermissionStore } from "./permissions.js";
import { createAggregator } from "./aggregator.js";
import { memoryConfigStorage } from "./config.js";
import { createWalletRouter } from "./wallet-router.js";
import { createApprovalManager } from "./approvals.js";
import {
  ErrorCodes,
  type DappRequest,
  type DappResponse,
  type WalletRequest,
} from "@mythdao/wallet-protocol";

const A1 = "0x1111111111111111111111111111111111111111";
const A2 = "0x2222222222222222222222222222222222222222";
const DAPP = "https://dapp.example";
const W1 = "https://wallet-one.example";
const W2 = "https://wallet-two.example";

interface Harness {
  deps: RouterDeps;
  sentToWallet: WalletRequest[];
  approveAll: () => void;
  lastResponse: () => DappResponse | undefined;
  call: (method: string, params?: unknown[]) => Promise<DappResponse>;
}

function makeHarness(opts?: { autoApprove?: boolean; executionPermissions?: boolean }): Harness {
  const registry = createRegistry();
  registry.register({ id: "w1", origin: W1, name: "Wallet One",
    capabilities: { executionPermissions: opts?.executionPermissions === true },
  });
  registry.register({ id: "w2", origin: W2, name: "Wallet Two" });
  registry.setAccounts("w1", [A1]);
  registry.setAccounts("w2", [A2]);

  const permissions = memoryPermissionStore();
  const configStorage = memoryConfigStorage();
  const aggregator = createAggregator({
    registry,
    permissions,
    getConfig: () => configStorage.get(),
  });

  const sentToWallet: WalletRequest[] = [];
  const walletRouter = createWalletRouter({
    sendToWallet: (_tabId, _corr, req) => {
      sentToWallet.push(req);
      // Auto-answer the request so promises resolve.
      queueMicrotask(() =>
        walletRouter.resolveWalletResponse(_tabId, _corr, {
          id: req.id,
          result: "0xsigned",
        }),
      );
    },
  });

  const autoApprove = opts?.autoApprove ?? true;
  const approvals = createApprovalManager((id) => {
    if (autoApprove) {
      queueMicrotask(() => approvals.resolve(id, { approved: true }));
    }
  });

  const events: Array<{ tabId: number; corr: string; event: unknown }> = [];
  const deps: RouterDeps = {
    passkey: { runCeremony: async () => { throw new Error("no ceremony in unit tests"); } },
    registry,
    permissions,
    aggregator,
    getConfig: () => configStorage.get(),
    rpcCall: (method) => Promise.resolve(`rpc:${method}`),
    walletRouter,
    approvals,
    emitToDapp: (tabId, corr, event) => {
      events.push({ tabId, corr, event });
    },
    dappOrigin: () => DAPP,
    walletChannel: (walletId) =>
      walletId === "w1"
        ? { tabId: 1, corr: "c1" }
        : walletId === "w2"
          ? { tabId: 2, corr: "c2" }
          : null,
  };

  const responses: DappResponse[] = [];
  return {
    deps,
    sentToWallet,
    approveAll: () => {
      for (const [id] of approvals.pending())
        approvals.resolve(id, { approved: true });
    },
    lastResponse: () => responses[responses.length - 1],
    call: (method, params) => {
      const req: DappRequest = { id: `t:${method}`, method };
      if (params !== undefined) req.params = params;
      return new Promise((resolve) => {
        routeDappRequest(deps, 1, "dc1", req, (res) => {
          responses.push(res);
          resolve(res);
        });
      });
    },
  };
}

describe("routeDappRequest", () => {
  it("eth_requestAccounts connects and returns merged accounts from both wallets", async () => {
    const h = makeHarness();
    const res = await h.call("eth_requestAccounts");
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual([A1.toLowerCase(), A2.toLowerCase()]);
    // grants persisted for both wallets
    expect(await h.deps.permissions.isGranted(DAPP, W1, A1, "*")).toBe(true);
    expect(await h.deps.permissions.isGranted(DAPP, W2, A2, "*")).toBe(true);
  });

  it("eth_accounts only discloses granted accounts", async () => {
    const h = makeHarness();
    const before = await h.call("eth_accounts");
    expect(before.result).toEqual([]);
    await h.call("eth_requestAccounts");
    const after = await h.call("eth_accounts");
    expect(after.result).toEqual([A1.toLowerCase(), A2.toLowerCase()]);
  });

  it("personal_sign routes to the owning wallet after connect", async () => {
    const h = makeHarness();
    await h.call("eth_requestAccounts");
    const res = await h.call("personal_sign", ["hello", A2]);
    expect(res.result).toBe("0xsigned");
    const req = h.sentToWallet.find((r) => r.kind === "signMessage");
    expect(req).toMatchObject({
      kind: "signMessage",
      address: A2,
      message: "hello",
    });
  });

  it("rejects signing for ungranted accounts with Unauthorized", async () => {
    const h = makeHarness();
    // grant only A1 via connect subset: connect grants all here, so instead
    // never connect and sign directly
    const res = await h.call("personal_sign", ["hello", A1]);
    expect(res.error?.code).toBe(ErrorCodes.Unauthorized);
  });

  it("eth_sendTransaction strips from and forwards the tx", async () => {
    const h = makeHarness();
    await h.call("eth_requestAccounts");
    const res = await h.call("eth_sendTransaction", [
      { from: A1, to: A2, value: "0x01" },
    ]);
    expect(res.result).toBe("0xsigned");
    const req = h.sentToWallet.find((r) => r.kind === "sendTransaction");
    expect(req).toMatchObject({ kind: "sendTransaction", address: A1 });
    if (req?.kind === "sendTransaction") {
      expect(req.tx).toEqual({ to: A2, value: "0x01" });
      expect("from" in req.tx).toBe(false);
    }
  });

  it("read methods are answered by the global RPC, not a wallet", async () => {
    const h = makeHarness();
    const res = await h.call("eth_blockNumber");
    expect(res.result).toBe("rpc:eth_blockNumber");
    expect(h.sentToWallet).toHaveLength(0);
  });

  it("eth_chainId reflects config", async () => {
    const h = makeHarness();
    const res = await h.call("eth_chainId");
    expect(res.result).toBe("0x1");
  });

  it("dispatches grants to the opted-in wallet with an origin from the channel", async () => {
    const h = makeHarness({ executionPermissions: true });
    await h.call("eth_requestAccounts");
    const params = [{ from: A1, to: A2, chainId: "0x1" }];
    const res = await h.call("wallet_requestExecutionPermissions", params);
    expect(res.result).toBe("0xsigned");
    expect(h.sentToWallet).toEqual([expect.objectContaining({
      kind: "executionPermission", address: A1, chainId: 1, dappOrigin: DAPP,
      method: "wallet_requestExecutionPermissions", params,
    })]);
  });

  it("does not grant from an unconnected or unsupported account", async () => {
    const h = makeHarness({ executionPermissions: true });
    const method = "wallet_requestExecutionPermissions";
    expect((await h.call(method, [{ from: A1 }])).error?.code).toBe(ErrorCodes.Unauthorized);
    await h.call("eth_requestAccounts");
    expect((await h.call(method, [{ from: A2 }])).error?.code).toBe(ErrorCodes.UnsupportedMethod);
    expect((await h.call(method, [{ from: A1 }, { from: A2 }])).error?.code).toBe(ErrorCodes.InvalidParams);
    expect(h.sentToWallet).toHaveLength(0);
  });

  it("unsupported methods get a 4200", async () => {
    const h = makeHarness();
    const res = await h.call("wallet_watchAsset");
    expect(res.error?.code).toBe(ErrorCodes.UnsupportedMethod);
  });

  it("user rejection maps to 4001", async () => {
    const registry = createRegistry();
    registry.register({ id: "w1", origin: W1, name: "W1" });
    registry.setAccounts("w1", [A1]);
    const permissions = memoryPermissionStore();
    const configStorage = memoryConfigStorage();
    const aggregator = createAggregator({
      registry,
      permissions,
      getConfig: () => configStorage.get(),
    });
    const approvals = createApprovalManager((id) => {
      queueMicrotask(() => approvals.resolve(id, { approved: false }));
    });
    const deps: RouterDeps = {
      passkey: { runCeremony: async () => { throw new Error("no ceremony in unit tests"); } },
      registry,
      permissions,
      aggregator,
      getConfig: () => configStorage.get(),
      rpcCall: () => Promise.resolve(null),
      walletRouter: createWalletRouter({ sendToWallet: () => {} }),
      approvals,
      emitToDapp: () => {},
      dappOrigin: () => DAPP,
      walletChannel: () => ({ tabId: 1, corr: "c1" }),
    };
    const res = await new Promise<DappResponse>((resolve) =>
      routeDappRequest(
        deps,
        1,
        "dc1",
        { id: "x", method: "eth_requestAccounts" },
        resolve,
      ),
    );
    expect(res.error?.code).toBe(ErrorCodes.UserRejectedRequest);
  });
});
