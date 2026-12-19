/**
 * Dapp request router: the merged wallet's method surface.
 *
 * Permission enforcement lives HERE (background only):
 *  - eth_accounts: only granted accounts are disclosed.
 *  - eth_requestAccounts: connect approval; grants written on approval.
 *  - signing/tx: grant for the account must exist AND a fresh approval is
 *    shown each time (unless config.sessionRememberApprovals).
 *  - read-only methods: answered from the global RPC client.
 */
import {
  AddressSchema,
  ErrorCodes,
  ExecutionPermissionMethodSchema,
  ProtocolError,
  type ExecutionPermissionMethod,
  TypedDataSchema,
  nextId,
  type DappRequest,
  type DappResponse,
  type DappEvent,
  type WalletRequest,
  type TransactionLike,
} from "@mythdao/wallet-protocol";
import type { WalletRegistry } from "./registry.js";
import type { PermissionStore } from "./permissions.js";
import type { Aggregator, MergedAccount } from "./aggregator.js";
import type { WallitifyConfig } from "./config.js";
import type { ApprovalManager, ApprovalAccountOption } from "./approvals.js";
import type { WalletRouter } from "./wallet-router.js";
import { runPasskeyAssertion, type PasskeyCeremonyTransport } from "./passkey.js";

export interface RouterDeps {
  registry: WalletRegistry;
  permissions: PermissionStore;
  aggregator: Aggregator;
  getConfig: () => Promise<WallitifyConfig>;
  rpcCall: (method: string, params?: unknown[]) => Promise<unknown>;
  walletRouter: WalletRouter;
  approvals: ApprovalManager;
  /** Push an event to a dapp channel. */
  emitToDapp(tabId: number, corr: string, event: DappEvent): void;
  /** tabId+corr → dapp origin, established at channel open. */
  dappOrigin(tabId: number, corr: string): string | null;
  /** walletId → tabId+corr channel it lives on. */
  walletChannel(walletId: string): { tabId: number; corr: string } | null;
  /** Extension-core passkey ceremony transport (wallitify_passkeyAssertion). */
  passkey: PasskeyCeremonyTransport;
  /** create-mode default passkey user binding (autolift pubkey, when configured). */
  defaultPasskeyBinding?: () => string | null;
}

/** Read-only methods answered from the global RPC URL. */
const READ_METHODS = new Set([
  "eth_call",
  "eth_estimateGas",
  "eth_getBalance",
  "eth_getCode",
  "eth_getStorageAt",
  "eth_getTransactionCount",
  "eth_getTransactionReceipt",
  "eth_getTransactionByHash",
  "eth_blockNumber",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_getLogs",
  "eth_feeHistory",
  "eth_syncing",
]);

const SIGN_METHODS = new Set([
  "personal_sign",
  "eth_sign",
  "eth_signTypedData",
  "eth_signTypedData_v3",
  "eth_signTypedData_v4",
  "eth_sendTransaction",
]);

function toErrorJson(err: unknown): { code: number; message: string } {
  if (err instanceof ProtocolError) {
    const j = err.toJSON();
    return { code: j.code, message: j.message };
  }
  if (err instanceof Error)
    return { code: ErrorCodes.InternalError, message: err.message };
  return { code: ErrorCodes.InternalError, message: "Unknown error" };
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function asString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

export async function routeDappRequest(
  deps: RouterDeps,
  tabId: number,
  corr: string,
  req: DappRequest,
  respond: (res: DappResponse) => void,
): Promise<void> {
  try {
    const result = await handle(deps, tabId, corr, req);
    respond({ id: req.id, result });
  } catch (err) {
    respond({ id: req.id, error: toErrorJson(err) });
  }
}

async function handle(
  deps: RouterDeps,
  tabId: number,
  corr: string,
  req: DappRequest,
): Promise<unknown> {
  const dappOrigin = deps.dappOrigin(tabId, corr);
  if (!dappOrigin)
    throw new ProtocolError(ErrorCodes.Unauthorized, "Unknown dapp channel");
  const { method } = req;
  const params = asArray(req.params);

  if (method === "eth_requestAccounts") return handleConnect(deps, dappOrigin);
  if (method === "eth_accounts") {
    const merged = await deps.aggregator.mergedAccounts(dappOrigin);
    return merged.map((m) => m.address);
  }
  if (method === "eth_chainId") {
    const cfg = await deps.getConfig();
    return `0x${cfg.chainId.toString(16)}`;
  }
  if (method === "net_version") {
    const cfg = await deps.getConfig();
    return String(cfg.chainId);
  }
  if (method === "wallet_switchEthereumChain") {
    return handleSwitchChain(deps, tabId, corr, dappOrigin, params[0]);
  }
  if (method === "wallitify_passkeyAssertion") {
    // Extension-core capability (T-8.8): ceremony on the caller's tab.
    const decision = await deps.approvals.request({
      kind: "passkeyAssertion",
      dappOrigin,
      payload: params[0],
    });
    if (!decision.approved) throw ProtocolError.userRejected();
    return runPasskeyAssertion(
      tabId,
      dappOrigin,
      params[0],
      deps.passkey,
      deps.defaultPasskeyBinding,
    );
  }
  if (method === "wallitify_mintSignature") {
    return handleMintSignature(deps, dappOrigin, params);
  }
  const delegation = ExecutionPermissionMethodSchema.safeParse(method);
  if (delegation.success) {
    if (req.params !== undefined && !Array.isArray(req.params)) {
      throw new ProtocolError(ErrorCodes.InvalidParams, "Expected array params");
    }
    return handleExecutionPermission(deps, dappOrigin, delegation.data, params);
  }
  if (SIGN_METHODS.has(method)) {
    return handleSign(deps, dappOrigin, method, params);
  }
  if (READ_METHODS.has(method)) {
    return deps.rpcCall(method, params);
  }
  throw new ProtocolError(
    ErrorCodes.UnsupportedMethod,
    `Unsupported method: ${method}`,
  );
}

async function handleExecutionPermission(
  deps: RouterDeps, dappOrigin: string, method: ExecutionPermissionMethod, params: unknown[],
): Promise<unknown> {
  const discovery = method === "wallet_getSupportedExecutionPermissions";
  const listing = method === "wallet_getGrantedExecutionPermissions";
  const issuing = method === "wallet_requestExecutionPermissions";
  if (params.length !== (discovery || listing ? 0 : 1)) {
    throw new ProtocolError(ErrorCodes.InvalidParams, "Unexpected permission parameter count");
  }
  const input = params[0];
  if (params.length && (!input || typeof input !== "object" || Array.isArray(input))) {
    throw new ProtocolError(ErrorCodes.InvalidParams, "Expected a permission object");
  }
  const requested = issuing ? (input as { from?: unknown }).from : undefined;
  if (requested !== undefined && !AddressSchema.safeParse(requested).success) {
    throw new ProtocolError(ErrorCodes.InvalidParams, "Invalid grantor address");
  }
  const accounts = await deps.aggregator.mergedAccounts(dappOrigin);
  const chosen = requested === undefined
    ? (accounts.length === 1 ? accounts[0] : undefined)
    : accounts.find(({ address }) => address.toLowerCase() === String(requested).toLowerCase());
  // Don't guess which wallet may list or revoke. The v1 route uses a single connected account.
  if (!chosen) {
    if (discovery) return {};
    if (listing && !accounts.length) return [];
    throw new ProtocolError(ErrorCodes.Unauthorized, "Connect one account or name the connected grantor when requesting a grant");
  }
  const wallet = deps.registry.get(chosen.walletId);
  if (!wallet?.capabilities?.executionPermissions) {
    if (discovery) return {};
    if (listing) return [];
    throw new ProtocolError(ErrorCodes.UnsupportedMethod, "Wallet has no execution permission handler");
  }
  const ch = deps.walletChannel(wallet.id);
  if (!ch) throw new ProtocolError(ErrorCodes.Disconnected, "Wallet channel unavailable");
  const { chainId } = await deps.getConfig();
  return deps.walletRouter.sendWalletRequest(ch.tabId, ch.corr, {
    id: nextId(), kind: "executionPermission", address: chosen.address, chainId, dappOrigin, method, params,
  });
}

async function handleConnect(
  deps: RouterDeps,
  dappOrigin: string,
): Promise<string[]> {
  // Candidate accounts: every live wallet's accounts, offered for selection.
  const candidates: ApprovalAccountOption[] = [];
  for (const wallet of deps.registry.all()) {
    for (const address of wallet.accounts) {
      candidates.push({
        address,
        walletId: wallet.id,
        walletOrigin: wallet.origin,
        walletName: wallet.name,
      });
    }
  }
  if (candidates.length === 0) {
    throw new ProtocolError(
      ErrorCodes.Unauthorized,
      "No wallets connected to Wallitify",
    );
  }

  const decision = await deps.approvals.request({
    kind: "connect",
    dappOrigin,
    accounts: candidates,
  });
  if (!decision.approved) throw ProtocolError.userRejected();

  const selected = decision.selectedAccounts ?? candidates;
  for (const sel of selected) {
    await deps.permissions.grant({
      dappOrigin,
      walletOrigin: sel.walletOrigin,
      account: sel.address,
      methods: ["*"],
      approvedAt: Date.now(),
    });
  }
  // Return the merged (deduped, routed) view of exactly what was granted.
  const merged = await deps.aggregator.mergedAccounts(dappOrigin);
  return merged.map((m: MergedAccount) => m.address);
}

async function handleSwitchChain(
  deps: RouterDeps,
  tabId: number,
  corr: string,
  dappOrigin: string,
  param: unknown,
): Promise<null> {
  const chainIdHex =
    typeof param === "object" && param !== null
      ? asString((param as Record<string, unknown>)["chainId"])
      : null;
  if (!chainIdHex)
    throw new ProtocolError(ErrorCodes.InvalidParams, "chainId is required");
  const chainId = Number.parseInt(chainIdHex, 16);
  if (!Number.isInteger(chainId) || chainId <= 0) {
    throw new ProtocolError(ErrorCodes.InvalidParams, "invalid chainId");
  }
  const decision = await deps.approvals.request({
    kind: "switchChain",
    dappOrigin,
    chainId,
  });
  if (!decision.approved) throw ProtocolError.userRejected();

  const cfg = await deps.getConfig();
  void cfg; // config write goes through the options UI path; session-level switch:
  deps.emitToDapp(tabId, corr, { type: "chainChanged", chainId: chainIdHex });
  return null;
}

async function handleMintSignature(
  deps: RouterDeps,
  dappOrigin: string,
  params: unknown[],
): Promise<unknown> {
  const arg = (params[0] ?? {}) as Record<string, unknown>;
  const address = asString(arg.address);
  const scheme = asString(arg.scheme);
  const digest = asString(arg.digest);
  if (
    !address ||
    !digest ||
    (scheme !== "slh-dsa-sha2-128s" &&
      scheme !== "ecdsa-secp256k1" &&
      scheme !== "passkey")
  )
    throw new ProtocolError(
      ErrorCodes.InvalidParams,
      "wallitify_mintSignature: {address, scheme, digest}",
    );

  const channel = await resolveWalletChannel(deps, dappOrigin, address);
  const wallet = deps.registry.get(channel.walletId);
  if (!wallet)
    throw new ProtocolError(
      ErrorCodes.Disconnected,
      "Owning wallet disconnected",
    );

  const granted =
    (await deps.permissions.isGranted(
      dappOrigin,
      wallet.origin,
      address,
      "*",
    )) ||
    (await deps.permissions.isGranted(
      dappOrigin,
      wallet.origin,
      address,
      "wallitify_mintSignature",
    ));
  if (!granted) {
    throw new ProtocolError(
      ErrorCodes.Unauthorized,
      `No grant for ${address} from ${dappOrigin}`,
    );
  }

  const decision = await deps.approvals.request({
    kind: "mintSignature",
    dappOrigin,
    walletOrigin: wallet.origin,
    walletName: wallet.name,
    account: address,
    payload: { scheme, digest },
    ...(wallet.capabilities?.smartAccounts !== undefined
      ? { smartAccount: wallet.capabilities.smartAccounts }
      : {}),
  });
  if (!decision.approved) throw ProtocolError.userRejected();

  return deps.walletRouter.sendWalletRequest(channel.tabId, channel.corr, {
    id: nextId(),
    kind: "mintSignature",
    address,
    scheme,
    digest,
  });
}

async function handleSign(
  deps: RouterDeps,
  dappOrigin: string,
  method: string,
  params: unknown[],
): Promise<unknown> {
  const { address, walletReq, approvalPayload } = buildWalletRequest(
    method,
    params,
  );

  const channel = await resolveWalletChannel(deps, dappOrigin, address);
  const wallet = deps.registry.get(channel.walletId);
  if (!wallet)
    throw new ProtocolError(
      ErrorCodes.Disconnected,
      "Owning wallet disconnected",
    );

  // Permission check: the dapp must hold a grant for this account.
  const granted =
    (await deps.permissions.isGranted(
      dappOrigin,
      wallet.origin,
      address,
      "*",
    )) ||
    (await deps.permissions.isGranted(
      dappOrigin,
      wallet.origin,
      address,
      method,
    ));
  if (!granted) {
    throw new ProtocolError(
      ErrorCodes.Unauthorized,
      `No grant for ${address} from ${dappOrigin}`,
    );
  }

  const decision = await deps.approvals.request({
    kind: approvalKind(method),
    dappOrigin,
    walletOrigin: wallet.origin,
    walletName: wallet.name,
    account: address,
    payload: approvalPayload,
    ...(wallet.capabilities?.smartAccounts !== undefined
      ? { smartAccount: wallet.capabilities.smartAccounts }
      : {}),
  });
  if (!decision.approved) throw ProtocolError.userRejected();

  return deps.walletRouter.sendWalletRequest(
    channel.tabId,
    channel.corr,
    walletReq,
  );
}

function approvalKind(
  method: string,
): "signMessage" | "signTypedData" | "sendTransaction" {
  if (method === "eth_sendTransaction") return "sendTransaction";
  if (method.startsWith("eth_signTypedData")) return "signTypedData";
  return "signMessage";
}

function buildWalletRequest(
  method: string,
  params: unknown[],
): { address: string; walletReq: WalletRequest; approvalPayload: unknown } {
  const id = nextId();
  if (method === "personal_sign") {
    const [message, address] = params;
    const addr = asString(address);
    const msg = asString(message);
    if (!addr || !msg)
      throw new ProtocolError(
        ErrorCodes.InvalidParams,
        "personal_sign: [message, address]",
      );
    return {
      address: addr,
      walletReq: { id, kind: "signMessage", address: addr, message: msg },
      approvalPayload: { message: msg },
    };
  }
  if (method === "eth_sign") {
    const [address, data] = params;
    const addr = asString(address);
    const d = asString(data);
    if (!addr || !d)
      throw new ProtocolError(
        ErrorCodes.InvalidParams,
        "eth_sign: [address, data]",
      );
    return {
      address: addr,
      walletReq: { id, kind: "signMessage", address: addr, message: d },
      approvalPayload: { message: d },
    };
  }
  if (method.startsWith("eth_signTypedData")) {
    const [address, typed] = params;
    const addr = asString(address);
    const parsed = typeof typed === "string" ? safeJson(typed) : typed;
    const td = TypedDataSchema.safeParse(parsed);
    if (!addr || !td.success) {
      throw new ProtocolError(
        ErrorCodes.InvalidParams,
        "signTypedData: [address, typedData]",
      );
    }
    return {
      address: addr,
      walletReq: {
        id,
        kind: "signTypedData",
        address: addr,
        typedData: td.data,
      },
      approvalPayload: td.data,
    };
  }
  // eth_sendTransaction
  const tx = params[0] as TransactionLike & { from?: string };
  const addr = asString(tx?.from);
  if (!tx || !addr) {
    throw new ProtocolError(
      ErrorCodes.InvalidParams,
      "eth_sendTransaction: [{ from, ... }]",
    );
  }
  const { from: _from, ...txRest } = tx;
  return {
    address: addr,
    walletReq: { id, kind: "sendTransaction", address: addr, tx: txRest },
    approvalPayload: tx,
  };
}

/**
 * Parse a JSON string into an object boundary type; returns null for
 * non-objects so downstream zod parsing fails cleanly.
 */
function safeJson(s: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(s);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function resolveWalletChannel(
  deps: RouterDeps,
  dappOrigin: string,
  address: string,
): Promise<{ tabId: number; corr: string; walletId: string }> {
  const wallet = await deps.aggregator.route(dappOrigin, address);
  if (!wallet) {
    throw new ProtocolError(
      ErrorCodes.Unauthorized,
      `No wallet can sign for ${address}`,
    );
  }
  const ch = deps.walletChannel(wallet.id);
  if (!ch)
    throw new ProtocolError(
      ErrorCodes.Disconnected,
      "Wallet channel unavailable",
    );
  return { ...ch, walletId: wallet.id };
}
