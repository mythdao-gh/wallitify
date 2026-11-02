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

describe("inflated envelope (GKE1-I must-know path)", () => {
  const ENVELOPE = {
    primaryType: "InflatedFlow",
    types: {
      InflatedArg: [
        { name: "abiType", type: "string" },
        { name: "value", type: "string" },
      ],
      InflatedStep: [
        { name: "kind", type: "string" },
        { name: "to", type: "string" },
        { name: "method", type: "string" },
        { name: "value", type: "string" },
        { name: "args", type: "InflatedArg[]" },
      ],
      InflatedFlow: [
        { name: "sourceHash", type: "bytes32" },
        { name: "steps", type: "InflatedStep[]" },
      ],
    },
    message: {
      sourceHash: "0x" + "12".repeat(32),
      steps: [
        {
          kind: "call",
          to: "0x2222222222222222222222222222222222222222",
          method: "transfer(address,uint256)",
          value: "0",
          args: [
            { abiType: "address", value: "0x3333333333333333333333333333333333333333" },
            { abiType: "uint256", value: "7" },
          ],
        },
        { kind: "send", to: "0x3333333333333333333333333333333333333333", method: "", value: "5", args: [] },
        { kind: "sign", to: "", method: "", value: "0x" + "ab".repeat(32), args: [] },
      ],
    },
  };

  it("detects and renders an InflatedFlow envelope", async () => {
    const { isInflatedFlowEnvelope, formatInflatedEnvelope } = await import("./flow-display");
    expect(isInflatedFlowEnvelope(ENVELOPE)).toBe(true);
    expect(isInflatedFlowEnvelope({ types: {} })).toBe(false);
    const d = formatInflatedEnvelope(ENVELOPE);
    expect(d.steps).toHaveLength(3);
    expect(d.steps[0]!.title).toBe("transfer(address,uint256)");
    expect(d.steps[0]!.rows[1]!.value).toBe("0x3333333333333333333333333333333333333333");
    expect(d.steps[1]!.kind).toBe("Send");
    expect(d.steps[2]!.kind).toBe("Signature commitment");
    expect(d.sourceHash).toBe("0x" + "12".repeat(32));
  });
});

describe("multi-chain display (M-3)", () => {
  const TOPIC = "0x" + "ab".repeat(32);
  const MC = [
    { kind: "call" as const, chain: 1, to: TOKEN, data: { $abi: "transfer(address,uint256)", args: ["<me>", 7n] } },
    { kind: "await" as const, chain: 8453, event: { emitter: TOKEN, topic0: TOPIC, match: { topic1: "<step:0.tx>" } }, timeout: 600 },
    { kind: "call" as const, to: TOKEN, data: { $abi: "approve(address,uint256)", args: ["<me>", 1n] } },
  ];

  it("groups chains, inherits across segments, renders await", async () => {
    const d = formatFlow(MC, { me: ME });
    expect(d.chains).toEqual([1, 8453]);
    expect(d.steps[0]!.chainId).toBe(1);
    expect(d.steps[1]!.chainId).toBe(8453);
    expect(d.steps[2]!.chainId).toBe(8453); // inherited
    const w = d.steps[1]!;
    expect(w.kind).toBe("Wait");
    expect(w.title).toContain("Base");
    expect(w.rows.find((r) => r.label === "topic1")?.value).toContain("<step:0.tx>");
    expect(w.rows.find((r) => r.label === "timeout")?.value).toBe("600s");
  });

  it("single-chain flows report one chain", () => {
    const d = formatFlow([{ kind: "send" as const, to: "<me>", value: 5 }]);
    expect(d.chains).toEqual([]);
  });
});
