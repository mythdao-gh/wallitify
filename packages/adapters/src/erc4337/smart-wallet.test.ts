import { hashMessage, TypedDataEncoder } from "ethers";
import { describe, expect, it, vi } from "vitest";
import { Wallet, SigningKey, computeAddress, getBytes } from "ethers";
import type { Provider, FeeData } from "ethers";
import { signerAdapter, fromEthersWallet } from "../signer.js";
import { smartWalletAdapter } from "./smart-wallet.js";
import { ENTRYPOINT_V08, getUserOpHash, type UserOperation } from "./userop.js";
import type { BundlerClient } from "./bundler.js";
import type { PaymasterClient } from "./paymaster.js";
import { ErrorCodes } from "@mythdao/wallet-protocol";

const OWNER_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ownerWallet = new Wallet(OWNER_KEY);
const SMART = "0x9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a";
const TARGET = "0x2222222222222222222222222222222222222222";
const FACTORY = "0x3333333333333333333333333333333333333333";
const PAYMASTER = "0x4444444444444444444444444444444444444444";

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
  paymasterCalls: string[];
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

function fakePaymaster(captured: Captured): PaymasterClient {
  return {
    getPaymasterStubData: () => {
      captured.paymasterCalls.push("stub");
      return Promise.resolve({
        paymaster: PAYMASTER,
        paymasterData: "0xf1a1",
        paymasterVerificationGasLimit: 300_000n,
        paymasterPostOpGasLimit: 400_000n,
      });
    },
    getPaymasterData: () => {
      captured.paymasterCalls.push("final");
      return Promise.resolve({
        paymaster: PAYMASTER,
        paymasterData: "0xf2a2",
        paymasterVerificationGasLimit: 300_000n,
        paymasterPostOpGasLimit: 400_000n,
      });
    },
  };
}

function makeAdapter(
  captured: Captured,
  opts?: { deployed?: boolean; withPaymaster?: boolean },
) {
  const owner = signerAdapter({
    accounts: [fromEthersWallet(ownerWallet)],
    chainId: 1,
  });
  return smartWalletAdapter({
    owner,
    account: {
      address: SMART,
      factory: { address: FACTORY, factoryData: "0xdead" },
    },
    chainId: 1,
    rpc: fakeRpc({ deployed: opts?.deployed ?? true, nonce: 7n }),
    bundlerClient: fakeBundler(captured),
    ...(opts?.withPaymaster
      ? { paymasterClient: fakePaymaster(captured) }
      : {}),
    receiptPollMs: 1,
  });
}

describe("smartWalletAdapter", () => {
  it("getAccounts returns the smart account address", async () => {
    const captured: Captured = { sent: [], estimates: 0, paymasterCalls: [] };
    const adapter = makeAdapter(captured);
    expect(await adapter({ id: "1", kind: "getAccounts" })).toEqual([SMART]);
  });

  it("sendTransaction on a deployed account: no initCode, owner signs userOpHash", async () => {
    const captured: Captured = { sent: [], estimates: 0, paymasterCalls: [] };
    const adapter = makeAdapter(captured, { deployed: true });
    const txHash = await adapter({
      id: "2",
      kind: "sendTransaction",
      address: SMART,
      tx: { to: TARGET, value: "0x10", data: "0x" },
    });
    expect(txHash).toBe("0xontxhash");

    const op = captured.sent[0]!;
    expect(op.sender).toBe(SMART);
    expect(op.factory).toBeNull();
    expect(op.nonce).toBe(7n);
    expect(op.callGasLimit).toBe(100_000n);
    expect(op.verificationGasLimit).toBe(200_000n);
    expect(op.preVerificationGas).toBe(50_000n);
    expect(op.maxFeePerGas).toBe(1_000_000_000n);

    // The signature must recover the OWNER over the userOpHash of the op
    // WITHOUT its signature field.
    const { signature: _sig, ...unsigned } = op;
    const hash = getUserOpHash(unsigned as UserOperation, ENTRYPOINT_V08, 1n);
    const recovered = SigningKey.recoverPublicKey(getBytes(hash), op.signature);
    expect(computeAddress(recovered)).toBe(ownerWallet.address);

    // callData is the default execute(to, value, data) encoding.
    expect(op.callData.startsWith("0xb61d27f6")).toBe(true);
  });

  it("counterfactual account includes factory + factoryData on first send", async () => {
    const captured: Captured = { sent: [], estimates: 0, paymasterCalls: [] };
    const adapter = makeAdapter(captured, { deployed: false });
    await adapter({
      id: "3",
      kind: "sendTransaction",
      address: SMART,
      tx: { to: TARGET },
    });
    const op = captured.sent[0]!;
    expect(op.factory).toBe(FACTORY);
    expect(op.factoryData).toBe("0xdead");
  });

  it("paymaster flow: stub before estimate, final data before signing", async () => {
    const captured: Captured = { sent: [], estimates: 0, paymasterCalls: [] };
    const adapter = makeAdapter(captured, { withPaymaster: true });
    await adapter({
      id: "4",
      kind: "sendTransaction",
      address: SMART,
      tx: { to: TARGET },
    });
    expect(captured.paymasterCalls).toEqual(["stub", "final"]);
    const op = captured.sent[0]!;
    expect(op.paymaster).toBe(PAYMASTER);
    expect(op.paymasterData).toBe("0xf2a2"); // final, not stub
    expect(op.paymasterVerificationGasLimit).toBe(300_000n);
  });

  it("signMessage signs the raw EIP-191 digest (ERC-1271 bare-sig semantics)", async () => {
    const captured: Captured = { sent: [], estimates: 0, paymasterCalls: [] };
    const adapter = makeAdapter(captured);
    const sig = (await adapter({
      id: "5",
      kind: "signMessage",
      address: SMART,
      message: "hello",
    })) as string;
    // The account's isValidSignature checks the owner's BARE signature over
    // the raw EIP-191 digest. For ECDSA owners this equals signMessage
    // (ethers signs exactly that digest); the path MATTERS for raw-format
    // owners (SLH-DSA), where a prefix-wrapping signMessage would sign the
    // wrong bytes — mintSignature/signDigest never wrap.
    expect(sig).toBe(
      ownerWallet.signingKey.sign(hashMessage("hello")).serialized,
    );
  });

  it("signTypedData signs the raw EIP-712 digest (bare-sig semantics)", async () => {
    const captured: Captured = { sent: [], estimates: 0, paymasterCalls: [] };
    const adapter = makeAdapter(captured);
    const typedData = {
      domain: { name: "AuthMock", version: "1", chainId: 31337, verifyingContract: SMART },
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
        ],
      },
      primaryType: "TransferWithAuthorization",
      message: { from: SMART, to: TARGET, value: 5 },
    };
    const sig = (await adapter({
      id: "5b",
      kind: "signTypedData",
      address: SMART,
      typedData,
    })) as string;
    const digest = TypedDataEncoder.hash(
      typedData.domain,
      typedData.types,
      typedData.message,
    );
    expect(sig).toBe(ownerWallet.signingKey.sign(digest).serialized);
  });

  it("switchChain accepts only the configured chain", async () => {
    const captured: Captured = { sent: [], estimates: 0, paymasterCalls: [] };
    const adapter = makeAdapter(captured);
    expect(
      await adapter({ id: "6", kind: "switchChain", chainId: 1 }),
    ).toBeNull();
    await expect(
      adapter({ id: "7", kind: "switchChain", chainId: 137 }),
    ).rejects.toMatchObject({
      code: ErrorCodes.ChainDisconnected,
    });
  });

  it("receipt failure surfaces as an error", async () => {
    const owner = signerAdapter({
      accounts: [fromEthersWallet(ownerWallet)],
      chainId: 1,
    });
    const failingBundler: BundlerClient = {
      ...fakeBundler({ sent: [], estimates: 0, paymasterCalls: [] }),
      getUserOperationReceipt: () =>
        Promise.resolve({
          userOpHash: "0xophash",
          entryPoint: ENTRYPOINT_V08,
          sender: SMART,
          nonce: "0x0",
          actualGasCost: "0x0",
          actualGasUsed: "0x0",
          success: false,
          receipt: { transactionHash: "0x0", blockNumber: "0x1" },
        }),
    };
    const adapter = smartWalletAdapter({
      owner,
      account: { address: SMART },
      chainId: 1,
      rpc: fakeRpc({ deployed: true, nonce: 0n }),
      bundlerClient: failingBundler,
    });
    await expect(
      adapter({
        id: "8",
        kind: "sendTransaction",
        address: SMART,
        tx: { to: TARGET },
      }),
    ).rejects.toMatchObject({ code: ErrorCodes.InternalError });
  });

  it("eth_sendUserOperation passthrough works", async () => {
    const captured: Captured = { sent: [], estimates: 0, paymasterCalls: [] };
    const adapter = makeAdapter(captured);
    const hash = await adapter({
      id: "9",
      kind: "custom",
      method: "eth_sendUserOperation",
      params: [
        { sender: SMART, nonce: "0x1", callData: "0x", signature: "0x00" },
      ],
    });
    expect(hash).toBe("0xophash1234");
    expect(captured.sent[0]!.sender).toBe(SMART);
  });
});
