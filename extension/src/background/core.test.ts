import { describe, expect, it, vi } from "vitest";
import { createRegistry, type RegisteredWallet } from "./registry.js";
import { memoryPermissionStore } from "./permissions.js";
import { createAggregator } from "./aggregator.js";
import { memoryConfigStorage, DEFAULT_CONFIG } from "./config.js";
import { createRpcClient, RpcError } from "./rpc.js";

const A1 = "0x1111111111111111111111111111111111111111";
const A2 = "0x2222222222222222222222222222222222222222";
const A3 = "0x3333333333333333333333333333333333333333";
const DAPP = "https://dapp.example";
const W1_ORIGIN = "https://wallet-one.example";
const W2_ORIGIN = "https://wallet-two.example";

function makeWallet(
  id: string,
  origin: string,
  registeredAt: number,
): Omit<RegisteredWallet, "registeredAt" | "accounts" | "seq"> {
  return { id, origin, name: `Wallet ${id}` };
}

describe("WalletRegistry", () => {
  it("registers, tracks accounts, disconnects", () => {
    const events: string[] = [];
    const reg = createRegistry({
      onRegistered: (w) => events.push(`reg:${w.id}`),
      onDisconnected: (w) => events.push(`dc:${w.id}`),
    });
    reg.register(makeWallet("w1", W1_ORIGIN, 1));
    reg.setAccounts("w1", [A1, A2]);
    expect(reg.all()).toHaveLength(1);
    expect(reg.walletsForAddress(A1).map((w) => w.id)).toEqual(["w1"]);
    expect(events).toEqual(["reg:w1"]);
    reg.disconnect("w1");
    expect(reg.all()).toHaveLength(0);
    expect(events).toEqual(["reg:w1", "dc:w1"]);
  });

  it("normalizes account case", () => {
    const reg = createRegistry();
    reg.register(makeWallet("w1", W1_ORIGIN, 1));
    reg.setAccounts("w1", [A1.toUpperCase().replace("0X", "0x")]);
    expect(reg.walletsForAddress(A1)).toHaveLength(1);
  });

  it("blocks configured origins", () => {
    const reg = createRegistry();
    expect(
      reg.isBlocked("https://evil.example", ["https://evil.example"]),
    ).toBe(true);
    expect(reg.isBlocked(W1_ORIGIN, ["https://evil.example"])).toBe(false);
  });
});

describe("PermissionStore", () => {
  it("grants, checks methods, revokes, audits", async () => {
    const store = memoryPermissionStore();
    await store.grant({
      dappOrigin: DAPP,
      walletOrigin: W1_ORIGIN,
      account: A1,
      methods: ["eth_accounts", "personal_sign"],
      approvedAt: 1,
    });
    expect(await store.isGranted(DAPP, W1_ORIGIN, A1, "personal_sign")).toBe(
      true,
    );
    expect(
      await store.isGranted(DAPP, W1_ORIGIN, A1, "eth_sendTransaction"),
    ).toBe(false);
    expect(await store.visibleAccounts(DAPP, W1_ORIGIN)).toEqual([
      A1.toLowerCase(),
    ]);

    await store.revoke(DAPP, W1_ORIGIN, A1);
    expect(await store.isGranted(DAPP, W1_ORIGIN, A1, "personal_sign")).toBe(
      false,
    );

    const audit = await store.audit();
    expect(audit.map((a) => a.action)).toEqual(["granted", "revoked"]);
  });

  it("wildcard grants cover any method; revokeAll clears a dapp", async () => {
    const store = memoryPermissionStore();
    await store.grant({
      dappOrigin: DAPP,
      walletOrigin: W1_ORIGIN,
      account: A1,
      methods: ["*"],
      approvedAt: 1,
    });
    await store.grant({
      dappOrigin: DAPP,
      walletOrigin: W2_ORIGIN,
      account: A2,
      methods: ["eth_accounts"],
      approvedAt: 2,
    });
    expect(
      await store.isGranted(DAPP, W1_ORIGIN, A1, "eth_sendTransaction"),
    ).toBe(true);
    await store.revokeAll(DAPP);
    expect(await store.grantsForDapp(DAPP)).toHaveLength(0);
  });
});

describe("Aggregator", () => {
  function setup(config?: Parameters<typeof memoryConfigStorage>[0]) {
    const registry = createRegistry();
    const permissions = memoryPermissionStore();
    const configStore = memoryConfigStorage(config);
    const agg = createAggregator({
      registry,
      permissions,
      getConfig: () => configStore.get(),
    });
    return { registry, permissions, agg };
  }

  it("merges accounts from two wallets into one list", async () => {
    const { registry, permissions, agg } = setup();
    registry.register(makeWallet("w1", W1_ORIGIN, 1));
    registry.register(makeWallet("w2", W2_ORIGIN, 2));
    registry.setAccounts("w1", [A1]);
    registry.setAccounts("w2", [A2, A3]);
    for (const [origin, acct] of [
      [W1_ORIGIN, A1],
      [W2_ORIGIN, A2],
      [W2_ORIGIN, A3],
    ] as const) {
      await permissions.grant({
        dappOrigin: DAPP,
        walletOrigin: origin,
        account: acct,
        methods: ["*"],
        approvedAt: 1,
      });
    }
    const merged = await agg.mergedAccounts(DAPP);
    expect(merged.map((m) => m.address).sort()).toEqual(
      [A1, A2, A3].map((a) => a.toLowerCase()).sort(),
    );
    expect(merged.find((m) => m.address === A1.toLowerCase())?.walletName).toBe(
      "Wallet w1",
    );
  });

  it("excludes wallets/accounts without grants", async () => {
    const { registry, permissions, agg } = setup();
    registry.register(makeWallet("w1", W1_ORIGIN, 1));
    registry.setAccounts("w1", [A1, A2]);
    await permissions.grant({
      dappOrigin: DAPP,
      walletOrigin: W1_ORIGIN,
      account: A1,
      methods: ["*"],
      approvedAt: 1,
    });
    const merged = await agg.mergedAccounts(DAPP);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.address).toBe(A1.toLowerCase());
  });

  it("dedupes an address exposed by two wallets and routes by recency by default", async () => {
    const { registry, permissions, agg } = setup();
    registry.register(makeWallet("w1", W1_ORIGIN, 1));
    registry.register(makeWallet("w2", W2_ORIGIN, 2)); // newer
    registry.setAccounts("w1", [A1]);
    registry.setAccounts("w2", [A1]);
    await permissions.grant({
      dappOrigin: DAPP,
      walletOrigin: W1_ORIGIN,
      account: A1,
      methods: ["*"],
      approvedAt: 1,
    });
    await permissions.grant({
      dappOrigin: DAPP,
      walletOrigin: W2_ORIGIN,
      account: A1,
      methods: ["*"],
      approvedAt: 1,
    });

    const merged = await agg.mergedAccounts(DAPP);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.walletId).toBe("w2");

    const routed = await agg.route(DAPP, A1);
    expect(routed?.id).toBe("w2");
  });

  it("preferred-wallets config breaks the tie", async () => {
    const { registry, permissions, agg } = setup({
      perDapp: { [DAPP]: { preferredWallets: [W1_ORIGIN] } },
    });
    registry.register(makeWallet("w1", W1_ORIGIN, 1));
    registry.register(makeWallet("w2", W2_ORIGIN, 2));
    registry.setAccounts("w1", [A1]);
    registry.setAccounts("w2", [A1]);
    await permissions.grant({
      dappOrigin: DAPP,
      walletOrigin: W1_ORIGIN,
      account: A1,
      methods: ["*"],
      approvedAt: 1,
    });
    await permissions.grant({
      dappOrigin: DAPP,
      walletOrigin: W2_ORIGIN,
      account: A1,
      methods: ["*"],
      approvedAt: 1,
    });
    const routed = await agg.route(DAPP, A1);
    expect(routed?.origin).toBe(W1_ORIGIN);
  });

  it("route returns null for unknown or unpermitted addresses", async () => {
    const { registry, agg } = setup();
    registry.register(makeWallet("w1", W1_ORIGIN, 1));
    registry.setAccounts("w1", [A1]);
    expect(await agg.route(DAPP, A1)).toBeNull(); // no grant yet
    expect(await agg.route(DAPP, A3)).toBeNull(); // unknown address
  });
});

describe("RpcClient", () => {
  it("calls the primary URL and parses results", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ result: "0x1" }),
    });
    const client = createRpcClient({
      urls: ["https://a.example"],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.call("eth_chainId")).resolves.toBe("0x1");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("falls back to the next URL on failure and sticks", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ result: "ok" }),
      });
    const client = createRpcClient({
      urls: ["https://a.example", "https://b.example"],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.call("eth_chainId")).resolves.toBe("ok");
    expect(client.currentUrl()).toBe("https://b.example");
    // sticky: second call goes straight to b
    await client.call("eth_blockNumber");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("surfaces JSON-RPC errors with code", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ error: { code: -32601, message: "not found" } }),
    });
    const client = createRpcClient({
      urls: ["https://a.example"],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.call("eth_nope")).rejects.toMatchObject({
      code: -32601,
    });
    await expect(client.call("eth_nope")).rejects.toBeInstanceOf(RpcError);
  });

  it("defaults to the llama endpoint when no URLs configured", () => {
    const client = createRpcClient({
      urls: [],
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    expect(client.currentUrl()).toBe(DEFAULT_CONFIG.rpcUrl);
  });
});
