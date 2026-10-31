// F-2: flow display formatter — template/instance rendering, canonical hash.
import { describe, it, expect } from "vitest";
import { formatFlow, canonicalJson, flowCanonicalHash } from "./flow-display";
import { id } from "ethers";

const ME = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const TOKEN = "0x2222222222222222222222222222222222222222";
const FLOW = [
  {
    kind: "sign" as const,
    data: {
      $712: {
        domain: { name: "App", version: "1", chainId: 31337, verifyingContract: TOKEN },
        types: { Permit: [{ name: "owner", type: "address" }, { name: "value", type: "uint256" }] },
        primaryType: "Permit",
        message: { owner: "<me>", value: "<amount:tip>" },
      },
    },
  },
  {
    kind: "call" as const,
    to: TOKEN,
    data: { $abi: "transfer(address,uint256)", args: ["<me>", "<amount:tip>"] },
  },
  { kind: "send" as const, to: "<me>", value: 5 },
];

describe("formatFlow", () => {
  it("renders a template with labeled placeholder sources", () => {
    const d = formatFlow(FLOW);
    expect(d.template).toBe(true);
    expect(d.steps).toHaveLength(3);
    expect(d.steps[1]!.title).toBe("transfer(address, uint256)");
    const arg0 = d.steps[1]!.rows.find((r) => r.label === "arg 0 (address)");
    expect(arg0?.value).toBe("<me> — connected account");
    const permitValue = d.steps[0]!.rows.find((r) => r.label === "value");
    expect(permitValue?.value).toContain("viewer amount (tip)");
  });

  it("renders resolved values with sources, computes the 712 digest when bound", () => {
    const d = formatFlow(FLOW, { me: ME, amounts: { tip: 7n } });
    expect(d.template).toBe(false);
    const arg1 = d.steps[1]!.rows.find((r) => r.label === "arg 1 (uint256)");
    expect(arg1?.value).toBe("7 (viewer amount (tip))");
    expect(d.steps[0]!.rows.some((r) => r.label === "digest")).toBe(true);
  });

  it("marks raw bytecode and reports sizes", () => {
    const d = formatFlow([{ kind: "call", to: TOKEN, data: { $bytes: "0xdeadbeef" } }]);
    expect(d.template).toBe(false);
    expect(d.steps[0]!.rows[1]!.value).toContain("raw bytecode, 4 bytes");
  });

  it("rejects invalid flows (validator-gated)", () => {
    expect(() => formatFlow([{ kind: "call", to: "send to <me> now", data: { $bytes: "0x" } }])).toThrow(
      /embedded in a longer string/,
    );
  });
});

describe("canonical identity", () => {
  it("canonicalJson sorts object keys recursively", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it("flowCanonicalHash is key-order independent", () => {
    const a = [{ kind: "send" as const, to: ME, value: 5 }];
    const b = [{ value: 5, to: ME, kind: "send" as const }];
    expect(flowCanonicalHash(a)).toBe(flowCanonicalHash(b));
    expect(flowCanonicalHash(a)).toBe(id(canonicalJson(a)));
  });
});
