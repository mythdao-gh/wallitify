import { describe, expect, it } from "vitest";
import {
  WalletRequestSchema,
  WalletResponseSchema,
  WalletManifestSchema,
  WalletEventSchema,
  TransactionLikeSchema,
  AddressSchema,
  PasskeyAssertionRequestSchema,
  PasskeyAssertionResultSchema,
} from "./wallet.js";
import { DappRequestSchema, DappEventSchema } from "./dapp.js";
import { ProtocolError, ErrorCodes } from "./errors.js";
import { nextId, tag, matchesNonce } from "./ids.js";

const ADDR = "0x1111111111111111111111111111111111111111";

describe("AddressSchema", () => {
  it("accepts a valid address", () => {
    expect(AddressSchema.parse(ADDR)).toBe(ADDR);
  });
  it("rejects short / non-hex / missing prefix", () => {
    expect(AddressSchema.safeParse("0x1234").success).toBe(false);
    expect(
      AddressSchema.safeParse("1111111111111111111111111111111111111111")
        .success,
    ).toBe(false);
    expect(
      AddressSchema.safeParse("0xZZZZ111111111111111111111111111111111111")
        .success,
    ).toBe(false);
  });
});

describe("WalletRequestSchema", () => {
  it("parses every request kind", () => {
    const cases = [
      { id: "1", kind: "getAccounts" },
      { id: "2", kind: "signMessage", address: ADDR, message: "hello" },
      {
        id: "3",
        kind: "signTypedData",
        address: ADDR,
        typedData: {
          domain: {},
          types: { Mail: [{ name: "x", type: "string" }] },
          primaryType: "Mail",
          message: { x: "y" },
        },
      },
      {
        id: "4",
        kind: "sendTransaction",
        address: ADDR,
        tx: { to: ADDR, value: "0x01" },
      },
      { id: "5", kind: "switchChain", chainId: 1 },
      { id: "6", kind: "custom", method: "wallet_watchAsset", params: {} },
      { id: "7", kind: "mintSignature", address: ADDR, scheme: "slh-dsa-sha2-128s", digest: "0x" + "ab".repeat(32) },
      { id: "8", kind: "mintSignature", address: ADDR, scheme: "passkey", digest: "0x" + "00".repeat(32) },
    ];
    for (const c of cases) expect(WalletRequestSchema.parse(c).id).toBe(c.id);
  });

  it("rejects unknown kind and missing fields", () => {
    expect(
      WalletRequestSchema.safeParse({ id: "1", kind: "nope" }).success,
    ).toBe(false);
    expect(
      WalletRequestSchema.safeParse({
        id: "1",
        kind: "signMessage",
        address: ADDR,
      }).success,
    ).toBe(false);
    expect(WalletRequestSchema.safeParse({ kind: "getAccounts" }).success).toBe(
      false,
    );
  });
});

describe("TransactionLikeSchema", () => {
  it("rejects odd-length hex data", () => {
    expect(TransactionLikeSchema.safeParse({ data: "0x123" }).success).toBe(
      false,
    );
    expect(TransactionLikeSchema.safeParse({ data: "0x1234" }).success).toBe(
      true,
    );
  });
});

describe("WalletResponseSchema", () => {
  it("accepts result and error shapes", () => {
    expect(
      WalletResponseSchema.parse({ id: "1", result: [ADDR] }).result,
    ).toEqual([ADDR]);
    expect(
      WalletResponseSchema.parse({
        id: "1",
        error: { code: 4001, message: "rejected" },
      }).error?.code,
    ).toBe(4001);
  });
});

describe("WalletManifestSchema", () => {
  it("requires a name, caps length", () => {
    expect(WalletManifestSchema.safeParse({}).success).toBe(false);
    expect(
      WalletManifestSchema.safeParse({ name: "x".repeat(65) }).success,
    ).toBe(false);
    expect(WalletManifestSchema.parse({ name: "Test Wallet" }).name).toBe(
      "Test Wallet",
    );
  });
});

describe("passkeyAssertion schemas", () => {
  it("accepts a valid get-mode request and result", () => {
    const req = PasskeyAssertionRequestSchema.parse({
      rpId: "example.com",
      challenge: "0x" + "cd".repeat(32),
      mode: "get",
      allowCredentials: ["0x" + "01".repeat(16)],
    });
    expect(req.mode).toBe("get");
    const res = PasskeyAssertionResultSchema.parse({
      credentialId: "0x" + "01".repeat(16),
      clientDataJSON: "0x" + "02".repeat(40),
      authenticatorData: "0x" + "03".repeat(37),
      signature: "0x" + "04".repeat(70),
    });
    expect(res.credentialId).toContain("0101");
  });

  it("accepts create-mode with user binding and public key output", () => {
    PasskeyAssertionRequestSchema.parse({
      rpId: "example.com",
      challenge: "0x" + "cd".repeat(32),
      mode: "create",
      userBinding: "0x" + "ee".repeat(32),
    });
    PasskeyAssertionResultSchema.parse({
      credentialId: "0x01",
      clientDataJSON: "0x02",
      authenticatorData: "0x03",
      signature: "0x04",
      publicKeyX: "0x" + "aa".repeat(32),
      publicKeyY: "0x" + "bb".repeat(32),
    });
  });

  it("rejects bad challenges and odd hex", () => {
    expect(
      PasskeyAssertionRequestSchema.safeParse({
        rpId: "example.com",
        challenge: "0x0",
        mode: "get",
      }).success,
    ).toBe(false);
    expect(
      PasskeyAssertionRequestSchema.safeParse({
        rpId: "example.com",
        challenge: "0xzz" + "00".repeat(30),
        mode: "get",
      }).success,
    ).toBe(false);
  });
});

describe("WalletEventSchema / DappEventSchema / DappRequestSchema", () => {
  it("parses events", () => {
    expect(
      WalletEventSchema.parse({
        type: "permissionRevoked",
        dappOrigin: "https://a.b",
        accounts: [ADDR],
      }).type,
    ).toBe("permissionRevoked");
    expect(
      DappEventSchema.parse({ type: "accountsChanged", accounts: [ADDR] }).type,
    ).toBe("accountsChanged");
    expect(
      DappEventSchema.parse({ type: "chainChanged", chainId: "0x1" }).type,
    ).toBe("chainChanged");
    expect(
      DappRequestSchema.parse({ id: "1", method: "eth_accounts" }).method,
    ).toBe("eth_accounts");
  });
});

describe("ProtocolError", () => {
  it("serializes to wire shape", () => {
    const err = ProtocolError.userRejected();
    expect(err.code).toBe(ErrorCodes.UserRejectedRequest);
    expect(err.toJSON()).toEqual({
      code: 4001,
      message: "User rejected the request",
    });
  });
});

describe("ids", () => {
  it("generates unique, prefix-tagged ids", () => {
    const a = nextId();
    const b = nextId();
    expect(a).not.toBe(b);
    expect(a.startsWith("req:")).toBe(true);
  });
  it("nonce tagging round-trips", () => {
    const t = tag({ hello: 1 });
    expect(matchesNonce(t, t.nonce)).toBe(true);
    expect(matchesNonce(t, "other")).toBe(false);
    expect(matchesNonce(null, t.nonce)).toBe(false);
  });
});
