/**
 * UI message handler: serves the popup, options page, and approval window
 * over chrome.runtime messaging. All requests are validated; all mutations
 * go through the same stores the dapp path uses.
 */
import type { ConfigStorage, WallitifyConfig } from "./config.js";
import type {
  PermissionStore,
  PermissionGrant,
  AuditEntry,
} from "./permissions.js";
import type { WalletRegistry, RegisteredWallet } from "./registry.js";
import type {
  ApprovalManager,
  ApprovalRequest,
  ApprovalDecision,
} from "./approvals.js";

export interface UiDeps {
  config: ConfigStorage;
  permissions: PermissionStore;
  registry: WalletRegistry;
  approvals: ApprovalManager;
  /**
   * Called after any revocation so the background can push accountsChanged
   * to the affected dapp's open channels.
   */
  notifyRevocation?: (dappOrigin: string) => void | Promise<void>;
  /** Called after a config change that may enable/disable the built-in wallet. */
  refreshAutoliftWallet?: () => void | Promise<void>;
}

export interface UiState {
  config: WallitifyConfig;
  wallets: Array<Omit<RegisteredWallet, "accounts"> & { accounts: string[] }>;
}

export type UiMessage =
  | { kind: "getState" }
  | { kind: "getConfig" }
  | { kind: "setConfig"; patch: Partial<WallitifyConfig> }
  | { kind: "getAudit" }
  | { kind: "getPermissions"; dappOrigin?: string }
  | {
      kind: "revoke";
      dappOrigin: string;
      walletOrigin: string;
      account: string;
    }
  | { kind: "revokeAll"; dappOrigin: string }
  | { kind: "getApproval"; id: string }
  | { kind: "resolveApproval"; id: string; decision: ApprovalDecision };

export type UiResponse =
  | {
      ok: true;
      state?: UiState;
      config?: WallitifyConfig;
      audit?: AuditEntry[];
      grants?: PermissionGrant[];
      approval?: { id: string; req: ApprovalRequest } | null;
      resolved?: boolean;
    }
  | { ok: false; error: string };

export function isUiMessage(msg: unknown): msg is UiMessage {
  return (
    typeof msg === "object" &&
    msg !== null &&
    typeof (msg as { kind?: unknown }).kind === "string"
  );
}

/** Sanitize a config patch: only known keys, correct primitive shapes. */
function sanitizeConfigPatch(patch: unknown): Partial<WallitifyConfig> | null {
  if (typeof patch !== "object" || patch === null) return null;
  const p = patch as Record<string, unknown>;
  const out: Partial<WallitifyConfig> = {};
  if (typeof p["rpcUrl"] === "string") out.rpcUrl = p["rpcUrl"];
  if (
    Array.isArray(p["fallbackRpcUrls"]) &&
    p["fallbackRpcUrls"].every((u) => typeof u === "string")
  ) {
    out.fallbackRpcUrls = p["fallbackRpcUrls"] as string[];
  }
  if (
    typeof p["chainId"] === "number" &&
    Number.isInteger(p["chainId"]) &&
    p["chainId"] > 0
  ) {
    out.chainId = p["chainId"];
  }
  if (typeof p["sessionRememberApprovals"] === "boolean") {
    out.sessionRememberApprovals = p["sessionRememberApprovals"];
  }
  if (
    Array.isArray(p["blockedWalletOrigins"]) &&
    p["blockedWalletOrigins"].every((o) => typeof o === "string")
  ) {
    out.blockedWalletOrigins = p["blockedWalletOrigins"] as string[];
  }
  if (typeof p["autoliftStore"] === "string" && /^(0x[0-9a-fA-F]{40})?$/.test(p["autoliftStore"])) {
    out.autoliftStore = p["autoliftStore"];
  }
  if (p["bundlers"] !== undefined) {
    const b = sanitizeBundlers(p["bundlers"]);
    if (b !== null) out.bundlers = b;
  }
  return out;
}

/** bundlers: Record<decimal chainId, { url, paymasterUrl? }> with http(s) urls. */
function sanitizeBundlers(input: unknown): WallitifyConfig["bundlers"] | null {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return null;
  const out: WallitifyConfig["bundlers"] = {};
  for (const [chainId, entry] of Object.entries(
    input as Record<string, unknown>,
  )) {
    if (!/^\d+$/.test(chainId) || Number.parseInt(chainId, 10) <= 0)
      return null;
    if (typeof entry !== "object" || entry === null) return null;
    const e = entry as Record<string, unknown>;
    if (typeof e["url"] !== "string" || !/^https?:\/\//.test(e["url"]))
      return null;
    const clean: { url: string; paymasterUrl?: string } = { url: e["url"] };
    if (e["paymasterUrl"] !== undefined) {
      if (
        typeof e["paymasterUrl"] !== "string" ||
        !/^https?:\/\//.test(e["paymasterUrl"])
      )
        return null;
      clean.paymasterUrl = e["paymasterUrl"];
    }
    out[chainId] = clean;
  }
  return out;
}

export async function handleUiMessage(
  deps: UiDeps,
  msg: UiMessage,
): Promise<UiResponse> {
  switch (msg.kind) {
    case "getState": {
      const config = await deps.config.get();
      return { ok: true, state: { config, wallets: deps.registry.all() } };
    }
    case "getConfig":
      return { ok: true, config: await deps.config.get() };
    case "setConfig": {
      const patch = sanitizeConfigPatch(msg.patch);
      if (!patch) return { ok: false, error: "invalid patch" };
      const config = await deps.config.set(patch);
      await deps.refreshAutoliftWallet?.();
      return { ok: true, config };
    }
    case "getAudit":
      return { ok: true, audit: await deps.permissions.audit() };
    case "getPermissions": {
      const audit = await deps.permissions.audit();
      void audit;
      // Grants for one dapp or all dapps: filter from the store's audit-free view.
      const grants =
        msg.dappOrigin !== undefined
          ? await deps.permissions.grantsForDapp(msg.dappOrigin)
          : await allGrants(deps.permissions);
      return { ok: true, grants };
    }
    case "revoke":
      await deps.permissions.revoke(
        msg.dappOrigin,
        msg.walletOrigin,
        msg.account,
      );
      await deps.notifyRevocation?.(msg.dappOrigin);
      return { ok: true };
    case "revokeAll":
      await deps.permissions.revokeAll(msg.dappOrigin);
      await deps.notifyRevocation?.(msg.dappOrigin);
      return { ok: true };
    case "getApproval": {
      const pending = deps.approvals.pending();
      const req = pending.get(msg.id);
      return { ok: true, approval: req ? { id: msg.id, req } : null };
    }
    case "resolveApproval":
      return {
        ok: true,
        resolved: deps.approvals.resolve(msg.id, msg.decision),
      };
    default:
      return { ok: false, error: "unknown message kind" };
  }
}

async function allGrants(
  permissions: PermissionStore,
): Promise<PermissionGrant[]> {
  // PermissionStore has no "list all" by design (dapp-scoped). Derive the
  // distinct dapp origins from the audit log, then collect per-dapp grants.
  const audit = await permissions.audit();
  const origins = [...new Set(audit.map((a) => a.dappOrigin))];
  const all: PermissionGrant[] = [];
  for (const origin of origins) {
    all.push(...(await permissions.grantsForDapp(origin)));
  }
  return all;
}
