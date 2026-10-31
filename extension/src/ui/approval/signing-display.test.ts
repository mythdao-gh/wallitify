import { describe, it, expect } from "vitest";
import { hashMessage, TypedDataEncoder } from "ethers";
import { formatPersonalSign, formatTypedData } from "./signing-display.js";

describe("formatPersonalSign", () => {
  it("renders printable UTF-8 text with the EIP-191 digest", () => {
    const d = formatPersonalSign("hello world");
    expect(d.kind).toBe("text");
    expect(d.body).toBe("hello world");
    expect(d.digest).toBe(hashMessage("hello world"));
  });

  it("renders hex payloads as text when they decode to printable UTF-8", () => {
    const hex = "0x" + Buffer.from("sign in", "utf8").toString("hex");
    const d = formatPersonalSign(hex);
    expect(d.kind).toBe("text");
    expect(d.body).toBe("sign in");
    // personal_sign treats 0x-prefixed payloads as hex bytes (MetaMask
    // semantics); the digest is over the DECODED bytes.
    expect(d.digest).toBe(hashMessage(Buffer.from(hex.slice(2), "hex")));
  });

  it("falls back to hex for non-printable payloads", () => {
    const d = formatPersonalSign("0x00ff01");
    expect(d.kind).toBe("hex");
    expect(d.body).toBe("0x00ff01");
  });
});

describe("formatTypedData", () => {
  const td = {
    domain: {
      name: "AuthMock",
      version: "1",
      chainId: 31337,
      verifyingContract: "0x" + "aa".repeat(20),
    },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    message: {
      from: "0x" + "a1".repeat(20),
      to: "0x" + "b0".repeat(20),
      value: 300,
      nonce: "0x" + "42".repeat(32),
    },
  };

  it("renders domain rows, fields, and the exact 712 digest", () => {
    const d = formatTypedData(td);
    expect(d.primaryType).toBe("TransferWithAuthorization");
    expect(d.domain.map((r) => r.label)).toEqual([
      "Contract name",
      "Version",
      "Chain",
      "Verifying contract",
    ]);
    expect(d.fields.map((r) => r.label)).toEqual(["from", "to", "value", "nonce"]);
    expect(d.digest).toBe(TypedDataEncoder.hash(td.domain, td.types, td.message));
  });

  it("infers the primary type when omitted and flattens nested structs", () => {
    const nested = {
      domain: { name: "T" },
      types: {
        Outer: [{ name: "inner", type: "Inner" }],
        Inner: [
          { name: "a", type: "uint256" },
          { name: "b", type: "string" },
        ],
      },
      message: { inner: { a: 1, b: "x" } },
    };
    const d = formatTypedData(nested);
    expect(d.primaryType).toBe("Outer");
    expect(d.fields.map((r) => r.label)).toEqual(["inner.a", "inner.b"]);
  });
});
