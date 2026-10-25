import { describe, expect, it } from "vitest";
import { Wallet, SigningKey, computeAddress, concat, keccak256, SigningKey as EthersSigningKey, hashMessage, getBytes } from "ethers";
import type { Provider, FeeData } from "ethers";
import { signerAdapter, fromEthersWallet } from "../signer.js";
import { smartWalletAdapter } from "./smart-wallet.js";
import {
  cellAdapter,
  EXECUTE_7821_SELECTOR,
  encode7821BatchCall,
  predictCellAddress,
  predictWalletAddress,
  SLHDSA_128S_GAS_FLOORS,
  sphincWalletAdapter,
  ERC7821_BATCH_MODE,
} from "./pq-wallet.js";
import { ENTRYPOINT_V08, getUserOpHash, type UserOperation } from "./userop.js";
import type { BundlerClient } from "./bundler.js";
import { ErrorCodes } from "@gkgo/wallet-protocol";

/**
 * PQ smart-account adapters (master plan §6.5): the owner handler here stands in
 * for an SLH-DSA signer — it signs the userOpHash digest deterministically and
 * returns an arbitrary-length hex "signature" (real deployments use 7,856-byte
 * SLH-DSA-SHA2-128s signatures).
 */
const OWNER_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ownerWallet = new Wallet(OWNER_KEY);
const PUBKEY = "0x" + "11".repeat(32);
const SMART = "0x9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a";
const BEACON = "0x3333333333333333333333333333333333333333";
const STORE = "0x5555555555555555555555555555555555555555";
const TARGET = "0x2222222222222222222222222222222222222222";

function fakeRpc(opts: { deployed: boolean; nonce: bigint }): Provider {
  return {
    getCode: () => Promise.resolve(opts.deployed ? "0x6001600155" : "0x"),
    call: () =>
      Promise.resolve("0x" + opts.nonce.toString(16).padStart(64, "0")),
    getFeeData: () =>
      Promise.resolve({
        maxFeePerGas: 1_000_000_000n,
        maxPriorityFeePerGas: 1_500_000_000n,
        gasPrice: null,
      } as unknown as FeeData),
    getTransactionCount: () => Promise.resolve(0),
    getNetwork: () => Promise.resolve({ chainId: 1n }),
  } as unknown as Provider;
}

interface Captured {
  sent: UserOperation[];
  estimates: number;
}

function fakeBundler(captured: Captured): BundlerClient {
  return {
    estimateUserOperationGas: () => {
      captured.estimates += 1;
      return Promise.resolve({
        callGasLimit: 100_000n,
        verificationGasLimit: 200_000n,
        preVerificationGas: 50_000n,
      });
    },
    sendUserOperation: (op) => {
      captured.sent.push(op);
      return Promise.resolve("0xophash1234");
    },
    getUserOperationReceipt: () =>
      Promise.resolve({
        userOpHash: "0xophash1234",
        entryPoint: ENTRYPOINT_V08,
        sender: SMART,
        nonce: "0x0",
        actualGasCost: "0x0",
        actualGasUsed: "0x0",
        success: true,
        receipt: { transactionHash: "0xontxhash", blockNumber: "0x1" },
      }),
    supportedEntryPoints: () => Promise.resolve([ENTRYPOINT_V08]),
  };
}

/** Stand-in SLH-DSA owner: signs the digest with an EOA key but returns a
 * 7856-byte "signature" shaped like the real PQ flow. */
function pqOwnerHandler() {
  const inner = signerAdapter({
    accounts: [fromEthersWallet(ownerWallet)],
    chainId: 1,
  });
  return async (req: Parameters<typeof inner>[0]): Promise<unknown> => {
    const result = await inner(req);
    if ((req as { method?: string }).method === "eth_signDigest" && typeof result === "string") {
      // wrap into a 7856-byte hex blob like an SLH-DSA-SHA2-128s signature
      return "0x" + result.slice(2).padEnd(7856 * 2, "a1");
    }
    return result;
  };
}

function makeSphincAdapter(captured: Captured, opts?: { deployed?: boolean }) {
  return sphincWalletAdapter({
    owner: pqOwnerHandler() as never,
    account: { pubkey: PUBKEY, address: SMART, beaconAddress: BEACON },
    chainId: 1,
    rpc: fakeRpc({ deployed: opts?.deployed ?? true, nonce: 7n }),
    bundlerClient: fakeBundler(captured),
    receiptPollMs: 1,
  });
}

function makeCellAdapter(captured: Captured, opts?: { deployed?: boolean }) {
  return cellAdapter({
    owner: pqOwnerHandler() as never,
    account: { pubkey: PUBKEY, address: SMART, storeAddress: STORE },
    chainId: 1,
    rpc: fakeRpc({ deployed: opts?.deployed ?? true, nonce: 7n }),
    bundlerClient: fakeBundler(captured),
    receiptPollMs: 1,
  });
}

describe("encode7821BatchCall", () => {
  it("uses the real execute(bytes32,bytes) selector", () => {
    const encoded = encode7821BatchCall(TARGET, 1n, "0xdead");
    expect(encoded.slice(0, 10)).toBe(EXECUTE_7821_SELECTOR);
  });

  it("encodes the single call as a one-element Execution batch", () => {
    const encoded = encode7821BatchCall(TARGET, 16n, "0xbeef");
    expect(encoded.toLowerCase()).toContain(TARGET.slice(2).toLowerCase());
    expect(encoded.toLowerCase()).toContain("beef");
  });
});

describe("sphincWalletAdapter", () => {
  it("sendTransaction: arbitrary-length owner signature accepted (raw format)", async () => {
    const captured: Captured = { sent: [], estimates: 0 };
    const adapter = makeSphincAdapter(captured);
    const txHash = await adapter({
      id: "1",
      kind: "sendTransaction",
      address: SMART,
      tx: { to: TARGET, value: "0x0", data: "0x" },
    });
    expect(txHash).toBe("0xontxhash");
    const op = captured.sent[0]!;
    // 7856-byte signature passed through (SLH-DSA-SHA2-128s shape)
    expect(op.signature.startsWith("0x")).toBe(true);
    expect(op.signature.length).toBe(2 + 7856 * 2);
  });

  it("callData is ERC-7821 batch execute(mode, executionData)", async () => {
    const captured: Captured = { sent: [], estimates: 0 };
    const adapter = makeSphincAdapter(captured);
    await adapter({
      id: "2",
      kind: "sendTransaction",
      address: SMART,
      tx: { to: TARGET, value: "0x10", data: "0x" },
    });
    const op = captured.sent[0]!;
    expect(op.callData.slice(0, 10)).toBe(EXECUTE_7821_SELECTOR);
  });

  it("gas floors lift bundler estimates to SLH-DSA requirements", async () => {
    const captured: Captured = { sent: [], estimates: 0 };
    const adapter = makeSphincAdapter(captured);
    await adapter({
      id: "3",
      kind: "sendTransaction",
      address: SMART,
      tx: { to: TARGET, value: "0x0", data: "0x" },
    });
    const op = captured.sent[0]!;
    expect(op.verificationGasLimit).toBe(SLHDSA_128S_GAS_FLOORS.verificationGasLimit);
    expect(op.preVerificationGas).toBe(SLHDSA_128S_GAS_FLOORS.preVerificationGas);
  });

  it("counterfactual: initCode deploys via WalletProvider.construct(bytes,uint256)", async () => {
    const captured: Captured = { sent: [], estimates: 0 };
    const adapter = makeSphincAdapter(captured, { deployed: false });
    await adapter({
      id: "4",
      kind: "sendTransaction",
      address: SMART,
      tx: { to: TARGET, value: "0x0", data: "0x" },
    });
    const op = captured.sent[0]!;
    expect(op.factory).toBe(BEACON);
    expect(op.factoryData?.toLowerCase()).toContain(PUBKEY.slice(2).toLowerCase());
  });

  it("rejects non-32-byte pubkeys up front", () => {
    expect(() =>
      sphincWalletAdapter({
        owner: pqOwnerHandler() as never,
        account: { pubkey: "0x1234", address: SMART, beaconAddress: BEACON },
        chainId: 1,
        rpc: fakeRpc({ deployed: true, nonce: 0n }),
        bundlerClient: fakeBundler({ sent: [], estimates: 0 }),
      }),
    ).toThrow(/32-byte/);
  });
});

describe("cellAdapter", () => {
  it("sendTransaction: Store-deployed cell, raw signature, 7821 callData", async () => {
    const captured: Captured = { sent: [], estimates: 0 };
    const adapter = makeCellAdapter(captured);
    const txHash = await adapter({
      id: "5",
      kind: "sendTransaction",
      address: SMART,
      tx: { to: TARGET, value: "0x0", data: "0x" },
    });
    expect(txHash).toBe("0xontxhash");
    const op = captured.sent[0]!;
    expect(op.callData.slice(0, 10)).toBe(EXECUTE_7821_SELECTOR);
    expect(op.signature.length).toBe(2 + 7856 * 2);
  });

  it("counterfactual: initCode deploys via Store.newCellProxy(bytes)", async () => {
    const captured: Captured = { sent: [], estimates: 0 };
    const adapter = makeCellAdapter(captured, { deployed: false });
    await adapter({
      id: "6",
      kind: "sendTransaction",
      address: SMART,
      tx: { to: TARGET, value: "0x0", data: "0x" },
    });
    const op = captured.sent[0]!;
    expect(op.factory).toBe(STORE);
    expect(op.factoryData?.toLowerCase()).toContain(PUBKEY.slice(2).toLowerCase());
  });
});

describe("counterfactual address prediction", () => {
  it("WalletProxy: CREATE2 salted by the pubkey with (beacon, pubkey) init args", () => {
    // initCode shape pinned against the forge-deployed contracts:
    // creationCode ++ abi.encode(beacon, pubkey), salt = keccak256(pubkey)
    const creationCode = "0x6001600155"; // stand-in; the real code comes from forge
    const predicted = predictWalletAddress(BEACON, PUBKEY, creationCode);
    expect(predicted).toMatch(/^0x[0-9a-fA-F]{40}$/);
    const again = predictWalletAddress(BEACON, PUBKEY, creationCode);
    expect(again).toBe(predicted);
    const other = predictWalletAddress(BEACON, "0x" + "22".repeat(32), creationCode);
    expect(other).not.toBe(predicted);
  });

  it("CellProxy: CREATE2 salted by the pubkey with (store,) init args", () => {
    const creationCode = "0x6001600155";
    const predicted = predictCellAddress(STORE, PUBKEY, creationCode);
    expect(predicted).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });
});

describe("mintSignature (T-8.8)", () => {
  it("mints a raw digest signature for the slh-dsa scheme", async () => {
    const captured: Captured = { userOps: [], estimates: 0, receipts: 0 };
    const adapter = makeSphincAdapter(captured);
    const digest = "0x" + "ab".repeat(32);
    const result = (await adapter({
      id: "m1",
      kind: "mintSignature",
      address: SMART,
      scheme: "slh-dsa-sha2-128s",
      digest,
    })) as string;
    expect(result.startsWith("0x")).toBe(true);
    expect((result.length - 2) / 2).toBe(7856); // raw SLH-DSA-128s shape
  });

  it("rejects mismatched schemes for the account's format", async () => {
    const captured: Captured = { userOps: [], estimates: 0, receipts: 0 };
    const adapter = makeSphincAdapter(captured);
    await expect(
      adapter({
        id: "m2",
        kind: "mintSignature",
        address: SMART,
        scheme: "ecdsa-secp256k1",
        digest: "0x" + "ab".repeat(32),
      }),
    ).rejects.toThrow(/unsupported by this account/);
  });
});
