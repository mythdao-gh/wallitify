/**
 * flow-display: human-reviewable rendering of a GKE1 flow (template or
 * resolved instance), alongside the personal_sign / EIP-712 displays.
 *
 * Template mode renders placeholder tokens with their source labeled
 * ("connected account", "viewer amount (tip)", …); when resolution values
 * are supplied the resolved value is shown with the source noted. Every
 * display carries the flow's canonical-JSON hash so a reviewer can
 * cross-check the exact flow out-of-band.
 */
import { id } from "ethers";
import {
  validateFlow,
  validateSigRefs,
  parsePlaceholder,
  isPlaceholder,
  type Flow,
  type FlowExpr,
} from "@mythdao/flow-encoding";
import { formatTypedData, type DisplayRow } from "./signing-display";

export interface FlowDisplayOptions {
  /** Connected account — resolves <me> for display. */
  me?: string | undefined;
  /** Viewer-supplied amounts by label. */
  amounts?: Record<string, bigint> | undefined;
}

const CHAIN_NAMES: Record<number, string> = {
  1: "Ethereum mainnet",
  8453: "Base",
  10: "Optimism",
  42161: "Arbitrum One",
  31337: "local testnet",
};
export function chainName(id: number): string {
  return CHAIN_NAMES[id] ?? `chain ${id}`;
}

export interface FlowStepDisplay {
  index: number;
  /** Effective chain (steps inherit the previous step's chain). */
  chainId?: number | undefined;
  /** "Contract call" | "Send" | "Signature" */
  kind: string;
  /** One-line summary (method name, recipient, …). */
  title: string;
  rows: DisplayRow[];
}

export interface FlowDisplay {
  steps: FlowStepDisplay[];
  /** True when any placeholder is unresolved (template review). */
  template: boolean;
  /** keccak256 of the canonical JSON — the cross-checkable flow identity. */
  canonicalHash: string;
  /** Distinct chains touched, in order — drives the multi-chain banner. */
  chains: number[];
}

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalJson(value: unknown): string {
  // integers ≤ 2^53-1 render as bare JSON numbers (host-language-independent);
  // larger integers MUST arrive as strings over JSON anyway
  if (typeof value === "bigint")
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? JSON.stringify(Number(value)) : JSON.stringify(value.toString());
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

/** The flow identity a reviewer can cross-check against the dApp/stream. */
export function flowCanonicalHash(flow: Flow): string {
  return id(canonicalJson(flow));
}

function placeholderSource(token: string): string {
  const ph = parsePlaceholder(token);
  switch (ph.kind) {
    case "me":
      return "connected account";
    case "amount":
      return ph.label ? `viewer amount (${ph.label})` : "viewer amount";
    case "sig":
      return `signature from step ${ph.step}`;
    case "deadline":
      return `signing time + ${ph.seconds}s`;
    case "nonce":
      return "fresh random nonce";
    case "step":
      return `tx hash of step ${ph.step}`;
  }
}

function fmtValue(expr: FlowExpr, opts: FlowDisplayOptions, state: { template: boolean }): string {
  if (typeof expr === "string" && isPlaceholder(expr)) {
    const ph = parsePlaceholder(expr);
    let resolved: string | undefined;
    if (ph.kind === "me" && opts.me) resolved = opts.me;
    if (ph.kind === "amount" && opts.amounts?.[ph.label ?? ""] !== undefined)
      resolved = opts.amounts[ph.label ?? ""]!.toString();
    if (resolved === undefined) {
      state.template = true;
      return `${expr} — ${placeholderSource(expr)}`;
    }
    return `${resolved} (${placeholderSource(expr)})`;
  }
  if (typeof expr === "bigint") return expr.toString();
  if (typeof expr === "number" || typeof expr === "boolean") return String(expr);
  if (typeof expr === "string") return expr;
  if ("$bytes" in expr) {
    const n = (expr.$bytes.length - 2) / 2;
    return `${expr.$bytes.slice(0, 42)}${expr.$bytes.length > 42 ? "…" : ""} (raw bytecode, ${n} bytes)`;
  }
  if ("$concat" in expr) return expr.$concat.map((p) => fmtValue(p, opts, state)).join(" + ");
  if ("$abi" in expr) return fmtAbi(expr, opts, state).title;
  return JSON.stringify(expr);
}

function fmtAbi(
  node: { $abi: string; args: FlowExpr[] },
  opts: FlowDisplayOptions,
  state: { template: boolean },
): { title: string; rows: DisplayRow[] } {
  const name = node.$abi.slice(0, node.$abi.indexOf("("));
  const params = node.$abi
    .slice(node.$abi.indexOf("(") + 1, -1)
    .split(",")
    .filter((s) => s.length > 0);
  const rows = node.args.map((a, i) => ({
    label: `arg ${i}${params[i] ? ` (${params[i]})` : ""}`,
    value: fmtValue(a, opts, state),
    mono: typeof a === "string" && a.startsWith("0x"),
  }));
  return { title: `${name}(${params.join(", ")})`, rows };
}

function stepChainOf(step: Flow[number]): number | undefined {
  return "chain" in step ? step.chain : undefined;
}

/** Render a flow for review. Throws on invalid flows (validator-gated). */
export function formatFlow(flow: Flow, opts: FlowDisplayOptions = {}): FlowDisplay {
  validateFlow(flow);
  validateSigRefs(flow);
  const state = { template: false };
  let currentChain: number | undefined = undefined;
  const steps: FlowStepDisplay[] = flow.map((step, index) => {
    if (step.kind !== "sign" && stepChainOf(step) !== undefined) currentChain = stepChainOf(step);
    const chainId = step.kind === "sign" ? stepChainOf(step) : (stepChainOf(step) ?? currentChain);
    if (step.kind === "await") {
      const rows: DisplayRow[] = [
        { label: "emitter", value: fmtValue(step.event.emitter, opts, state), mono: true },
        { label: "event", value: step.event.topic0, mono: true },
        ...Object.entries(step.event.match ?? {}).map(([k, v]) => ({
          label: k,
          value: fmtValue(v, opts, state),
          mono: true,
        })),
        { label: "timeout", value: `${step.timeout ?? 300}s` },
      ];
      return { index, kind: "Wait", title: `wait for event${stepChainOf(step) ? ` on ${chainName(stepChainOf(step)!)}` : ""}`, rows, chainId };
    }
    if (step.kind === "send") {
      return {
        index,
        chainId,
        kind: "Send",
        title: `send ${fmtValue(step.value, opts, state)} wei`,
        rows: [
          { label: "to", value: fmtValue(step.to, opts, state), mono: true },
          { label: "value (wei)", value: fmtValue(step.value, opts, state) },
        ],
      };
    }
    if (step.kind === "call") {
      const rows: DisplayRow[] = [{ label: "to", value: fmtValue(step.to, opts, state), mono: true }];
      let title = "contract call";
      if (typeof step.data === "object" && "$abi" in step.data) {
        const abi = fmtAbi(step.data, opts, state);
        title = abi.title;
        rows.push(...abi.rows);
      } else {
        rows.push({ label: "data", value: fmtValue(step.data, opts, state), mono: true });
      }
      if (step.value !== undefined) rows.push({ label: "value (wei)", value: fmtValue(step.value, opts, state) });
      return { index, chainId, kind: "Contract call", title, rows };
    }
    // sign
    if (typeof step.data === "object" && "$712" in step.data) {
      const td = step.data.$712 as {
        domain: Record<string, unknown>;
        types: Record<string, { name: string; type: string }[]>;
        primaryType?: string;
        message: Record<string, FlowExpr>;
      };
      const rows: DisplayRow[] = Object.entries(td.domain).map(([k, v]) => ({
        label: `domain ${k}`,
        value: String(v),
        mono: typeof v === "string" && v.startsWith("0x"),
      }));
      const rawMsg: Record<string, unknown> = {};
      let fullyResolved = true;
      for (const [k, v] of Object.entries(td.message)) {
        if (typeof v === "string" && isPlaceholder(v)) {
          const ph = parsePlaceholder(v);
          if (ph.kind === "me" && opts.me) rawMsg[k] = opts.me;
          else if (ph.kind === "amount" && opts.amounts?.[ph.label ?? ""] !== undefined)
            rawMsg[k] = opts.amounts[ph.label ?? ""];
          else fullyResolved = false;
        } else if (typeof v !== "object" || v === null) rawMsg[k] = v;
        else fullyResolved = false; // nested node — annotated only
        rows.push({ label: k, value: fmtValue(v, opts, state) });
      }
      let primaryType = td.primaryType ?? "typed data";
      if (fullyResolved) {
        try {
          const d = formatTypedData({ domain: td.domain, types: td.types, message: rawMsg, ...(td.primaryType !== undefined ? { primaryType: td.primaryType } : {}) });
          primaryType = d.primaryType;
          rows.push({ label: "digest", value: d.digest, mono: true });
        } catch {
          /* not hashable — leave the digest row out */
        }
      } else {
        state.template = true;
      }
      return { index, kind: "Signature", title: `EIP-712 ${primaryType}`, rows };
    }
    return {
      index,
      kind: "Signature",
      title: "personal_sign",
      rows: [{ label: "message", value: fmtValue(step.data, opts, state) }],
    };
  });
  const chains = [...new Set(steps.map((st) => st.chainId).filter((c): c is number => c !== undefined))];
  return { steps, template: state.template, canonicalHash: flowCanonicalHash(flow), chains };
}

/* ------------------------------------------------------------------ */
/* GKEI-I envelope detection + rendering (the must-know path): a        */
/* signTypedData payload whose primary type is InflatedFlow is a flow   */
/* the user must provably understand — render every step, and show the  */
/* sourceHash the deflator binds execution to.                          */
/* ------------------------------------------------------------------ */

export interface InflatedArgLike {
  abiType: string;
  value: string;
}
export interface InflatedStepLike {
  kind: string;
  to: string;
  method: string;
  value: string;
  args: InflatedArgLike[];
}
export interface InflatedEnvelopeLike {
  types?: Record<string, { name: string; type: string }[]>;
  primaryType?: string;
  message?: { sourceHash?: string; steps?: InflatedStepLike[] };
}

export function isInflatedFlowEnvelope(td: InflatedEnvelopeLike): boolean {
  return (
    !!td.types?.InflatedFlow &&
    (td.primaryType === "InflatedFlow" || td.primaryType === undefined) &&
    Array.isArray(td.message?.steps)
  );
}

export interface InflatedEnvelopeDisplay {
  steps: FlowStepDisplay[];
  sourceHash: string;
}

/** Render the message of an InflatedFlow envelope for approval review. */
export function formatInflatedEnvelope(td: InflatedEnvelopeLike): InflatedEnvelopeDisplay {
  const msg = td.message!;
  const steps: FlowStepDisplay[] = msg.steps!.map((s, index) => {
    if (s.kind === "sign") {
      return {
        index,
        kind: "Signature commitment",
        title: "off-chain signature (bound by hash)",
        rows: [{ label: "commitment", value: s.value, mono: true }],
      };
    }
    if (s.kind === "send") {
      return {
        index,
        kind: "Send",
        title: `send ${s.value} wei`,
        rows: [
          { label: "to", value: s.to, mono: true },
          { label: "value (wei)", value: s.value },
        ],
      };
    }
    return {
      index,
      kind: "Contract call",
      title: s.method,
      rows: [
        { label: "to", value: s.to, mono: true },
        ...s.args.map((a, i) => ({
          label: `arg ${i} (${a.abiType})`,
          value: a.value,
          mono: a.value.startsWith("0x"),
        })),
        ...(s.value !== "0" && s.value !== "" ? [{ label: "value (wei)", value: s.value }] : []),
      ],
    };
  });
  return { steps, sourceHash: msg.sourceHash ?? "" };
}
