/**
 * signing-display: human-reviewable renderings of signing payloads
 * (personal_sign messages and EIP-712 typed data), including the exact
 * digest that will be signed — so users (and smart-wallet owners) review
 * what the account will actually be asked to verify on-chain.
 */
import { hashMessage, TypedDataEncoder, getBytes } from "ethers";

export interface DisplayRow {
  label: string;
  value: string;
  /** mono = render in the code font (addresses, hashes). */
  mono?: boolean;
}

export interface PersonalSignDisplay {
  /** The message rendered as text when it is printable UTF-8, else hex. */
  kind: "text" | "hex";
  body: string;
  /** The EIP-191 digest that gets signed. */
  digest: string;
}

export interface TypedDataDisplay {
  domain: DisplayRow[];
  primaryType: string;
  /** Flattened "a.b.c" field paths → stringified values. */
  fields: DisplayRow[];
  /** The EIP-712 digest that gets signed. */
  digest: string;
}

function isPrintableUtf8(bytes: Uint8Array): boolean {
  try {
    const s = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // eslint-disable-next-line no-control-regex
    return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s);
  } catch {
    return false;
  }
}

/** personal_sign payloads arrive as hex (0x…) or raw text. */
export function formatPersonalSign(message: string): PersonalSignDisplay {
  const isHex = /^0x([0-9a-fA-F]{2})*$/.test(message);
  const bytes = isHex ? getBytes(message) : new TextEncoder().encode(message);
  const digest = hashMessage(isHex ? bytes : message);
  if (isPrintableUtf8(bytes)) {
    return {
      kind: "text",
      body: new TextDecoder().decode(bytes),
      digest,
    };
  }
  return {
    kind: "hex",
    body: isHex ? message : "0x" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""),
    digest,
  };
}

interface TypedDataLike {
  domain: Record<string, unknown>;
  types: Record<string, Array<{ name: string; type: string }>>;
  primaryType?: string;
  message: Record<string, unknown>;
}

function flatten(
  value: unknown,
  path: string,
  out: DisplayRow[],
): void {
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v !== "object" || v === null)) {
      out.push({ label: path, value: "[" + value.map(stringifyLeaf).join(", ") + "]" });
      return;
    }
    value.forEach((v, i) => flatten(v, `${path}[${i}]`, out));
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) flatten(v, path ? `${path}.${k}` : k, out);
    return;
  }
  out.push({ label: path, value: stringifyLeaf(value) });
}

function stringifyLeaf(v: unknown): string {
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v)) return v;
  if (typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v) && v.length > 20) return v;
  return String(v);
}

export function formatTypedData(td: TypedDataLike): TypedDataDisplay {
  const digest = TypedDataEncoder.hash(td.domain, td.types, td.message);
  const primaryType =
    td.primaryType ??
    (() => {
      // EIP-712: the primary type is the one not referenced by any other.
      const referenced = new Set<string>();
      for (const fields of Object.values(td.types)) {
        for (const f of fields) {
          const base = f.type.replace(/\[\]$/, "");
          if (td.types[base]) referenced.add(base);
        }
      }
      const candidates = Object.keys(td.types).filter((t) => !referenced.has(t));
      return candidates[0] ?? Object.keys(td.types)[0] ?? "";
    })();

  const domain: DisplayRow[] = [];
  const d = td.domain as Record<string, unknown>;
  if (d.name !== undefined) domain.push({ label: "Contract name", value: String(d.name) });
  if (d.version !== undefined) domain.push({ label: "Version", value: String(d.version) });
  if (d.chainId !== undefined) domain.push({ label: "Chain", value: String(d.chainId) });
  if (d.verifyingContract !== undefined)
    domain.push({ label: "Verifying contract", value: String(d.verifyingContract), mono: true });
  if (d.salt !== undefined) domain.push({ label: "Salt", value: String(d.salt), mono: true });

  const fields: DisplayRow[] = [];
  for (const [k, v] of Object.entries(td.message)) flatten(v, k, fields);

  return { domain, primaryType, fields, digest };
}
