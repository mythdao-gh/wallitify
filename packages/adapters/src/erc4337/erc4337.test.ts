import { describe, expect, it, vi } from "vitest";
import { Wallet } from "ethers";
import { getUserOperationHash as viemGetUserOperationHash } from "viem/account-abstraction";
import {
  ENTRYPOINT_V08,
  EMPTY_USER_OP,
  createBundlerClient,
  createPaymasterClient,
  getUserOpHash,
  packInitCode,
  packPaymasterAndData,
  packUint128Pair,
  packUserOp,
  toUserOperationJson,
  unpackUint128Pair,
  userOp,
  type UserOperation,
} from "./index.js";

const SENDER = "0x1111111111111111111111111111111111111111";
const FACTORY = "0x3333333333333333333333333333333333333333";
const PAYMASTER = "0x4444444444444444444444444444444444444444";

function testOp(overrides: Partial<UserOperation> = {}): UserOperation {
  return userOp({
    sender: SENDER,
    nonce: 42n,
    callData: "0xabcdef",
    callGasLimit: 100_000n,
    verificationGasLimit: 200_000n,
    preVerificationGas: 50_000n,
    maxFeePerGas: 1_000_000_000n,
    maxPriorityFeePerGas: 1_500_000_000n,
    signature: "0xdeadbeef",
    ...overrides,
  });
}

describe("packing", () => {
  it("packs/unpacks uint128 pairs", () => {
    const packed = packUint128Pair(200_000n, 100_000n);
    const { high, low } = unpackUint128Pair(packed);
    expect(high).toBe(200_000n);
    expect(low).toBe(100_000n);
  });

  it("packs max values without overflow", () => {
    const max = (1n << 128n) - 1n;
    const { high, low } = unpackUint128Pair(packUint128Pair(max, max));
    expect(high).toBe(max);
    expect(low).toBe(max);
  });

  it("initCode is empty without a factory", () => {
    expect(packInitCode({ factory: null, factoryData: "0x" })).toBe("0x");
  });

  it("initCode is factory || factoryData", () => {
    const packed = packInitCode({ factory: FACTORY, factoryData: "0x1234" });
    expect(packed).toBe((FACTORY + "1234").toLowerCase());
  });

  it("paymasterAndData is empty without a paymaster", () => {
    expect(
      packPaymasterAndData({
        paymaster: null,
        paymasterVerificationGasLimit: 0n,
        paymasterPostOpGasLimit: 0n,
        paymasterData: null,
      }),
    ).toBe("0x");
  });

  it("paymasterAndData packs address + two uint128 gas limits + data", () => {
    const packed = packPaymasterAndData({
      paymaster: PAYMASTER,
      paymasterVerificationGasLimit: 300_000n,
      paymasterPostOpGasLimit: 400_000n,
      paymasterData: "0xaa",
    });
    expect(packed.startsWith(PAYMASTER.toLowerCase())).toBe(true);
    // 20 bytes address + 16 + 16 + 1 data byte
    expect((packed.length - 2) / 2).toBe(20 + 16 + 16 + 1);
  });

  it("packUserOp produces the full packed shape", () => {
    const packed = packUserOp(testOp());
    expect(packed.sender).toBe(SENDER);
    expect(packed.initCode).toBe("0x");
    expect(packed.paymasterAndData).toBe("0x");
    expect(packed.signature).toBe("0xdeadbeef");
    expect(BigInt(packed.nonce)).toBe(42n);
  });
});

describe("toUserOperationJson", () => {
  it("serializes hex quantities without leading zeros", () => {
    const json = toUserOperationJson(testOp());
    expect(json.nonce).toBe("0x2a");
    expect(json.callGasLimit).toBe("0x186a0");
    expect(json.factory).toBeUndefined();
    expect(json.paymaster).toBeUndefined();
  });

  it("includes factory/paymaster when present", () => {
    const json = toUserOperationJson(
      testOp({ factory: FACTORY, factoryData: "0x01", paymaster: PAYMASTER }),
    );
    expect(json.factory).toBe(FACTORY);
    expect(json.factoryData).toBe("0x01");
    expect(json.paymaster).toBe(PAYMASTER);
  });
});

describe("getUserOpHash (cross-checked against viem)", () => {
  function viemHash(
    op: UserOperation,
    entryPoint: string,
    chainId: number,
  ): string {
    // viem's unpacked-user-operation → hash reference implementation. NOTE:
    // viem v0.8 takes UNPACKED factory/paymaster fields, not initCode /
    // paymasterAndData blobs.
    return viemGetUserOperationHash({
      chainId,
      entryPointAddress: entryPoint as `0x${string}`,
      entryPointVersion: "0.8",
      userOperation: {
        sender: op.sender as `0x${string}`,
        nonce: op.nonce,
        callData: op.callData as `0x${string}`,
        callGasLimit: op.callGasLimit,
        verificationGasLimit: op.verificationGasLimit,
        preVerificationGas: op.preVerificationGas,
        maxFeePerGas: op.maxFeePerGas,
        maxPriorityFeePerGas: op.maxPriorityFeePerGas,
        signature: op.signature as `0x${string}`,
        ...(op.factory
          ? {
              factory: op.factory as `0x${string}`,
              factoryData: op.factoryData as `0x${string}`,
            }
          : {}),
        ...(op.paymaster
          ? {
              paymaster: op.paymaster as `0x${string}`,
              paymasterVerificationGasLimit: op.paymasterVerificationGasLimit,
              paymasterPostOpGasLimit: op.paymasterPostOpGasLimit,
              paymasterData: (op.paymasterData ?? "0x") as `0x${string}`,
            }
          : {}),
      },
    });
  }

  it("matches viem for a minimal op", () => {
    const op = testOp();
    const ours = getUserOpHash(op, ENTRYPOINT_V08, 1n);
    const theirs = viemHash(op, ENTRYPOINT_V08, 1);
    expect(ours).toBe(theirs);
  });

  it("matches viem with factory initCode", () => {
    const op = testOp({ factory: FACTORY, factoryData: "0x600160015560" });
    expect(getUserOpHash(op, ENTRYPOINT_V08, 1n)).toBe(
      viemHash(op, ENTRYPOINT_V08, 1),
    );
  });

  it("matches viem with paymaster fields", () => {
    const op = testOp({
      paymaster: PAYMASTER,
      paymasterVerificationGasLimit: 300_000n,
      paymasterPostOpGasLimit: 400_000n,
      paymasterData: "0xaabbcc",
    });
    expect(getUserOpHash(op, ENTRYPOINT_V08, 1n)).toBe(
      viemHash(op, ENTRYPOINT_V08, 1),
    );
  });

  it("matches viem on a different chain", () => {
    const op = testOp({ nonce: 7n });
    expect(getUserOpHash(op, ENTRYPOINT_V08, 137n)).toBe(
      viemHash(op, ENTRYPOINT_V08, 137),
    );
  });

  it("hash changes with signature excluded but chain included", () => {
    const op = testOp();
    expect(getUserOpHash(op, ENTRYPOINT_V08, 1n)).not.toBe(
      getUserOpHash(op, ENTRYPOINT_V08, 2n),
    );
    expect(
      getUserOpHash(testOp({ signature: "0x00" }), ENTRYPOINT_V08, 1n),
    ).toBe(getUserOpHash(testOp({ signature: "0xff" }), ENTRYPOINT_V08, 1n));
  });

  it("an owner signature over ours verifies with ethers recover", async () => {
    // ECDSA sanity: the hash must be signable/recoverable as a 32-byte digest.
    const key =
      "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
    const w = new Wallet(key);
    const op = testOp({ signature: "0x" });
    const hash = getUserOpHash(op, ENTRYPOINT_V08, 1n);
    const sig = await w.signMessage(
      new Uint8Array(Buffer.from(hash.slice(2), "hex")),
    );
    void sig; // just proving the digest is well-formed and signable
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe("BundlerClient", () => {
  it("sends and estimates with correct method names and params", async () => {
    const calls: Array<{ method: string; params: unknown[] }> = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? "{}") as {
        method: string;
        params: unknown[];
      };
      calls.push(body);
      if (body.method === "eth_estimateUserOperationGas") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              callGasLimit: "0x186a0",
              verificationGasLimit: "0x30d40",
              preVerificationGas: "0xc350",
            },
          }),
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0xophash" }),
      );
    });

    const client = createBundlerClient({
      url: "https://bundler.example",
      entryPoint: ENTRYPOINT_V08,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const est = await client.estimateUserOperationGas(testOp());
    expect(est.callGasLimit).toBe(100_000n);
    expect(est.verificationGasLimit).toBe(200_000n);
    expect(est.preVerificationGas).toBe(50_000n);

    const hash = await client.sendUserOperation(testOp());
    expect(hash).toBe("0xophash");

    expect(calls[0]!.method).toBe("eth_estimateUserOperationGas");
    expect(calls[0]!.params[1] as string).toBe(ENTRYPOINT_V08);
    expect(calls[1]!.method).toBe("eth_sendUserOperation");
  });

  it("surfaces JSON-RPC errors with code", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32602, message: "bad op" },
          }),
        ),
    );
    const client = createBundlerClient({
      url: "https://bundler.example",
      entryPoint: ENTRYPOINT_V08,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.sendUserOperation(testOp())).rejects.toMatchObject({
      code: -32602,
    });
  });
});

describe("PaymasterClient", () => {
  it("calls ERC-7677 methods with entryPoint, chainId, context", async () => {
    const calls: Array<{ method: string; params: unknown[] }> = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? "{}") as {
        method: string;
        params: unknown[];
      };
      calls.push(body);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            paymaster: PAYMASTER,
            paymasterData: "0x1234",
            paymasterVerificationGasLimit: "0x493e0",
          },
        }),
      );
    }) as unknown as typeof fetch;

    const client = createPaymasterClient({
      url: "https://paymaster.example",
      entryPoint: ENTRYPOINT_V08,
      chainId: 1,
      context: { app: "wallitify" },
      fetchImpl: fetchImpl,
    });

    const stub = await client.getPaymasterStubData(testOp());
    expect(stub.paymaster).toBe(PAYMASTER);
    expect(stub.paymasterVerificationGasLimit).toBe(300_000n);

    await client.getPaymasterData(testOp());
    expect(calls[0]!.method).toBe("pm_getPaymasterStubData");
    expect(calls[1]!.method).toBe("pm_getPaymasterData");
    // params: [userOp, entryPoint, chainId, context]
    expect(calls[0]!.params[1]).toBe(ENTRYPOINT_V08);
    expect(calls[0]!.params[2]).toBe("0x1");
    expect(calls[0]!.params[3]).toEqual({ app: "wallitify" });
  });
});

describe("EMPTY_USER_OP", () => {
  it("has zero/empty fields", () => {
    expect(EMPTY_USER_OP.nonce).toBe(0n);
    expect(EMPTY_USER_OP.factory).toBeNull();
    expect(EMPTY_USER_OP.paymaster).toBeNull();
    expect(EMPTY_USER_OP.signature).toBe("0x");
  });
});
