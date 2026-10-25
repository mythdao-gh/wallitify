/**
 * Approval manager: pending user decisions for connect/sign/tx prompts.
 *
 * The UI (Phase 4 approval window) resolves pending approvals by id. The
 * manager itself is UI-agnostic: it receives an `openUi` callback that the
 * entry point wires to chrome.windows.create, and a timeout per PLAN.md
 * (5 minutes; the approval window pauses the wallet-request clock by
 * resolving before the wallet round-trip starts).
 */

export interface ApprovalAccountOption {
  address: string;
  walletId: string;
  walletOrigin: string;
  walletName: string;
}

export interface ApprovalRequest {
  kind:
    | "connect"
    | "signMessage"
    | "signTypedData"
    | "sendTransaction"
    | "switchChain"
    | "mintSignature"
    | "passkeyAssertion";
  dappOrigin: string;
  /** Present for account-bound prompts. */
  walletOrigin?: string;
  walletName?: string;
  account?: string;
  /** Connect prompts: the full candidate list for the user to pick from. */
  accounts?: ApprovalAccountOption[];
  /** Sign/tx prompts: decoded payload summary for display. */
  payload?: unknown;
  /** switchChain prompts: requested chain. */
  chainId?: number;
  /** True when the signing wallet declared smartAccounts capability. */
  smartAccount?: boolean;
}

export type ApprovalDecision =
  | { approved: true; selectedAccounts?: ApprovalAccountOption[] }
  | { approved: false };

export interface ApprovalManager {
  request(req: ApprovalRequest): Promise<ApprovalDecision>;
  /** Resolve a pending approval; returns false when id is unknown/expired. */
  resolve(id: string, decision: ApprovalDecision): boolean;
  pending(): ReadonlyMap<string, ApprovalRequest>;
}

export const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

export function createApprovalManager(
  openUi: (id: string, req: ApprovalRequest) => void,
  timeoutMs: number = APPROVAL_TIMEOUT_MS,
): ApprovalManager {
  const pendingMap = new Map<
    string,
    {
      req: ApprovalRequest;
      resolve: (d: ApprovalDecision) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let seq = 0;

  return {
    request(req) {
      seq += 1;
      const id = `approval:${Date.now().toString(36)}:${seq}`;
      return new Promise<ApprovalDecision>((resolve) => {
        const timer = setTimeout(() => {
          pendingMap.delete(id);
          resolve({ approved: false });
        }, timeoutMs);
        pendingMap.set(id, { req, resolve, timer });
        openUi(id, req);
      });
    },

    resolve(id, decision) {
      const entry = pendingMap.get(id);
      if (!entry) return false;
      clearTimeout(entry.timer);
      pendingMap.delete(id);
      entry.resolve(decision);
      return true;
    },

    pending() {
      const out = new Map<string, ApprovalRequest>();
      for (const [id, e] of pendingMap) out.set(id, e.req);
      return out;
    },
  };
}
