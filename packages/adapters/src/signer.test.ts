import { describe, expect, it, vi } from "vitest";
import { Wallet, Transaction, type Provider } from "ethers";
import { signerAdapter, fromEthersWallet } from "./signer.js";
import { ErrorCodes, type WalletRequest } from "@mythdao/wallet-protocol";

const KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const wallet = new Wallet(KEY);
const ADDRESS = wallet.address;

const OTHER = "0x2222222222222222222222222222222222222222";

describe("signerAdapter", () => {
  const adapter = signerAdapter({
    accounts: [fromEthersWallet(wallet)],
    chainId: 1,
  });

  it("returns accounts", async () => {
    expect(await adapter({ id: "1", kind: "getAccounts" })).toEqual([ADDRESS]);
  });

  it("signs messages with the right account", async () => {
    const sig = (await adapter({
      id: "2",
      kind: "signMessage",
      address: ADDRESS,
      message: "hello",
    })) as string;
    expect(sig).toBe(await wallet.signMessage("hello"));
  });

  it("rejects unknown accounts", async () => {
    await expect(
      adapter({ id: "3", kind: "signMessage", address: OTHER, message: "x" }),
    ).rejects.toMatchObject({ code: ErrorCodes.InvalidParams });
  });

  it("signs typed data", async () => {
    const typedData = {
      domain: { name: "Test" },
      types: { Mail: [{ name: "body", type: "string" }] },
      primaryType: "Mail",
      message: { body: "hi" },
    };
    const sig = (await adapter({
      id: "4",
      kind: "signTypedData",
      address: ADDRESS,
      typedData,
    })) as string;
    expect(sig).toBe(
      await wallet.signTypedData(
        typedData.domain,
        typedData.types,
        typedData.message,
      ),
    );
  });

  it("switchChain accepts only the configured chain", async () => {
    expect(
      await adapter({ id: "5", kind: "switchChain", chainId: 1 }),
    ).toBeNull();
    await expect(
      adapter({ id: "6", kind: "switchChain", chainId: 137 }),
    ).rejects.toMatchObject({
      code: ErrorCodes.ChainDisconnected,
    });
  });

  it("sendTransaction populates, signs, and broadcasts", async () => {
    const broadcasted: string[] = [];
    const fakeRpc = {
      getNetwork: () => Promise.resolve({ chainId: 1n }),
      getTransactionCount: () => Promise.resolve(7),
      getFeeData: () =>
        Promise.resolve({
          maxFeePerGas: 100n,
          maxPriorityFeePerGas: 2n,
          gasPrice: null,
        }),
      estimateGas: () => Promise.resolve(21000n),
      broadcastTransaction: (signed: string) => {
        broadcasted.push(signed);
        return Promise.resolve(null);
      },
    } as unknown as Provider;

    const a = signerAdapter({
      accounts: [fromEthersWallet(wallet)],
      rpc: fakeRpc,
      chainId: 1,
    });
    const hash = (await a({
      id: "7",
      kind: "sendTransaction",
      address: ADDRESS,
      tx: { to: OTHER, value: "0x01" },
    })) as string;

    expect(broadcasted).toHaveLength(1);
    const parsed = Transaction.from(broadcasted[0]!);
    expect(parsed.to?.toLowerCase()).toBe(OTHER.toLowerCase());
    expect(parsed.nonce).toBe(7);
    expect(parsed.maxFeePerGas).toBe(100n);
    expect(parsed.hash).toBe(hash);
  });

  it("sendTransaction without rpc errors cleanly", async () => {
    await expect(
      adapter({
        id: "8",
        kind: "sendTransaction",
        address: ADDRESS,
        tx: { to: OTHER },
      }),
    ).rejects.toMatchObject({ code: ErrorCodes.InternalError });
  });

  it("custom methods are unsupported", async () => {
    await expect(
      adapter({
        id: "9",
        kind: "custom",
        method: "wallet_watchAsset",
      } as WalletRequest),
    ).rejects.toMatchObject({ code: ErrorCodes.UnsupportedMethod });
  });
});
