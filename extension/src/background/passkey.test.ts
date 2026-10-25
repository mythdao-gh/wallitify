import { describe, expect, it } from "vitest";
import {
  rpIdMatchesOrigin,
  runPasskeyAssertion,
  validatePasskeyAssertion,
} from "./passkey.js";

const CH = "0x" + "cd".repeat(32);

describe("rpIdMatchesOrigin", () => {
  it("matches host and subdomains, rejects siblings", () => {
    expect(rpIdMatchesOrigin("example.com", "https://example.com")).toBe(true);
    expect(rpIdMatchesOrigin("example.com", "https://shop.example.com/x")).toBe(true);
    expect(rpIdMatchesOrigin("example.com", "https://example.com.evil.com")).toBe(false);
    expect(rpIdMatchesOrigin("ample.com", "https://example.com")).toBe(false);
    expect(rpIdMatchesOrigin("example.com", "not a url")).toBe(false);
  });
});

describe("validatePasskeyAssertion", () => {
  const base = { rpId: "example.com", challenge: CH, mode: "get" as const };
  it("accepts a valid request on a matching origin", () => {
    expect(() =>
      validatePasskeyAssertion("https://app.example.com", base),
    ).not.toThrow();
  });
  it("rejects rpId/origin mismatch", () => {
    expect(() => validatePasskeyAssertion("https://other.org", base)).toThrow(
      /does not cover origin/,
    );
  });
  it("rejects non-32-byte challenges", () => {
    expect(() =>
      validatePasskeyAssertion("https://example.com", { ...base, challenge: "0x00" }),
    ).toThrow(/32 bytes/);
  });
  it("create mode requires a 32-byte user binding", () => {
    expect(() =>
      validatePasskeyAssertion("https://example.com", {
        rpId: "example.com",
        challenge: CH,
        mode: "create",
      }),
    ).toThrow(/userBinding/);
  });
});

describe("runPasskeyAssertion", () => {
  it("validates then runs the ceremony via transport", async () => {
    const calls: unknown[] = [];
    const result = await runPasskeyAssertion(
      7,
      "https://example.com",
      { rpId: "example.com", challenge: CH, mode: "get" },
      {
        runCeremony: async (tabId, req) => {
          calls.push([tabId, req]);
          return {
            credentialId: "0x01",
            clientDataJSON: "0x02",
            authenticatorData: "0x03",
            signature: "0x04",
          };
        },
      },
    );
    expect(calls.length).toBe(1);
    expect(result.credentialId).toBe("0x01");
  });

  it("rejects malformed params before any ceremony", async () => {
    let called = 0;
    await expect(
      runPasskeyAssertion(
        7,
        "https://example.com",
        { rpId: "example.com", challenge: "bad", mode: "get" },
        { runCeremony: async () => { called++; throw new Error("unreachable"); } },
      ),
    ).rejects.toThrow();
    expect(called).toBe(0);
  });
});
