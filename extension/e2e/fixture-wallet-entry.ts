/**
 * T-6.4 fixture wallet: a real wallitify web wallet backed by the sphinc
 * SLH-DSA smart account. The page registers via the raw window.wallitify API
 * (like the userscript wallet), routes protocol requests into the
 * sphincWalletAdapter, and signs every digest with @noble/post-quantum's
 * SLH-DSA-SHA2-128s — the same parameter set Wallet.sol verifies on-chain.
 *
 * The bundle is built by the e2e setup (rolldown IIFE) and served on
 * https://fixture-wallet.example/ by the test's route handler.
 *
 * Window config injected by the route handler (before this script):
 *   window.__fixture = {
 *     rpcUrl, bundlerUrl, chainId, beaconAddress, predictedAddress,
 *     secretKey: "0x…",   // SLH-DSA-SHA2-128s secret key (64 bytes)
 *     publicKey: "0x…",   // the account's registered pubkey (32 bytes)
 *   };
 */
import { JsonRpcProvider, keccak256, concat, toUtf8Bytes } from "ethers";
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
import { sphincWalletAdapter } from "@mythdao/wallet-adapters/erc4337";
import type { WalletManifest, WalletRequest } from "@mythdao/wallet-protocol";
import { nativeGrantProvider, type GrantedNativeTransfer } from "../../../utils/contract-api/src/core/delegation.js";
import { nativeManagerBackend } from "../../../utils/contract-api/src/core/native-grant-backend.js";
import type { Address, Hex } from "../../../utils/contract-api/src/core/types.js";

type Stub = { register: (opts: WalletManifest) => unknown; apiVersion: number };

interface FixtureConfig {
  rpcUrl: string;
  bundlerUrl: string;
  chainId: number;
  beaconAddress: string;
  predictedAddress: string;
  secretKey: string;
  publicKey: string;
  implementation: string;
}

function waitForApi(cb: (api: Stub) => void, deadline: number): void {
  const w = window as unknown as { wallitify?: Stub };
  if (w.wallitify && w.wallitify.apiVersion === 1) {
    cb(w.wallitify);
    return;
  }
  if (Date.now() > deadline) throw new Error("[fixture] wallitify stub never appeared");
  setTimeout(() => waitForApi(cb, deadline), 25);
}

declare global {
  interface Window {
    __fixture?: FixtureConfig;
    __fixtureLog?: string[];
    __walletId?: string;
  }
}

function log(message: string): void {
  (window.__fixtureLog ??= []).push(message);
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "0x";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

waitForApi((api) => {
  const config = window.__fixture;
  if (!config) throw new Error("[fixture] config missing");
  log("config loaded");

  const session = api.register({ name: "SLH-DSA Fixture Wallet", capabilities: { smartAccounts: true, executionPermissions: true } }) as {
    ack: Promise<{ walletId: string }>;
    port: MessagePort;
  };
  session.ack.then((info) => {
    window.__walletId = info.walletId;
    log(`registered as ${info.walletId}`);
  });

  // The owner handler: signs any digest with the fixture's SLH-DSA key.
  const sk = hexToBytes(config.secretKey);
  // personal_sign semantics: EIP-191 prefix over the message bytes (the
  // post-quantum lane replaces only the recovery math, not the hashing).
  function eip191Digest(messageBytes: Uint8Array): Uint8Array {
    return hexToBytes(
      keccak256(
        concat([
          toUtf8Bytes(`\x19Ethereum Signed Message:\n${messageBytes.length}`),
          messageBytes,
        ]),
      ),
    );
  }
  const owner = async (req: { method?: string; kind?: string; params?: unknown[]; message?: unknown }): Promise<unknown> => {
    // The adapter asks the owner identity for its account list.
    if (req.kind === "getAccounts") return [config.predictedAddress];
    let messageBytes: Uint8Array;
    if (req.kind === "signMessage") {
      const message = typeof req.message === "string" ? req.message : String(req.message);
      messageBytes = message.startsWith("0x") ? hexToBytes(message) : new TextEncoder().encode(message);
    } else {
      const digestHex = (req.params as string[] | undefined)?.[1] ?? "";
      messageBytes = hexToBytes(digestHex);
    }
    const digest = req.kind === "signMessage" ? eip191Digest(messageBytes) : messageBytes;
    const signature = slh_dsa_sha2_128s.sign(digest, sk);
    log(`signed ${digest.length}B digest`);
    return bytesToHex(signature);
  };

  log(`rpc ${config.rpcUrl} bundler ${config.bundlerUrl}`);
  const provider = new JsonRpcProvider(config.rpcUrl, config.chainId, { staticNetwork: true });
  const adapter = sphincWalletAdapter({
    owner: owner as never,
    account: {
      pubkey: config.publicKey,
      address: config.predictedAddress,
      beaconAddress: config.beaconAddress,
    },
    chainId: config.chainId,
    rpc: provider,
    executionPermission: async (req): Promise<unknown> => {
      const account = config.predictedAddress as Address;
      const backend = nativeManagerBackend({
        account, chainId: `0x${config.chainId.toString(16)}`, manager: account, provider,
        verifyDeployment: async () => {
          const slot = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
          const beaconWord = await provider.getStorage(account, slot);
          if (beaconWord.slice(-40).toLowerCase() !== config.beaconAddress.slice(2).toLowerCase()) return false;
          const impl = await provider.call({ to: config.beaconAddress, data: "0x5c60da1b" });
          return impl.slice(-40).toLowerCase() === config.implementation.slice(2).toLowerCase();
        },
        executeAsAccount: async ({ to, data }) => await adapter({
          id: `${req.id}:owner`, kind: "sendTransaction", address: account, tx: { to, data },
        }) as Hex,
      });
      const key = `grants:${req.dappOrigin}:${backend.chainId}:${account}`;
      const list = (): GrantedNativeTransfer[] => JSON.parse(localStorage.getItem(key) ?? "[]");
      const confirm = (title: string, grant: unknown) => window.confirm(`${title}\nOrigin: ${req.dappOrigin}\n${JSON.stringify(grant, null, 2)}\nGrantor pays grant gas; session pays redemption gas.`);
      return nativeGrantProvider(req.dappOrigin, backend, {
        approve: async (_origin, grant) => confirm("Grant execution permission", grant) ? {} : false,
        confirmAdjustment: async (_origin, grant) => confirm("Approve reduced execution permission", grant),
        confirmRevocation: async (_origin, grant) => confirm("Revoke execution permission", grant),
      }, {
        list: async () => list(),
        put: async (_origin, grant) => localStorage.setItem(key, JSON.stringify([...list(), grant])),
        remove: async (_origin, grant) => localStorage.setItem(key, JSON.stringify(list().filter((x) => x.context !== grant.context))),
      })(req);
    },
    bundlerClient: {
      async estimateUserOperationGas() {
        // The adapter's SLH gas floors lift these to the real requirements.
        return {
          callGasLimit: 50_000n,
          verificationGasLimit: 100_000n,
          preVerificationGas: 10_000n,
        };
      },
      async sendUserOperation(op: unknown) {
        const response = await fetch(config.bundlerUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          // BigInts are not JSON-serializable — hex-quantity them like the
          // real bundler client does.
          body: JSON.stringify(
            { jsonrpc: "2.0", id: Date.now(), method: "mock_sendUserOperation", params: [op] },
            (_, v) => (typeof v === "bigint" ? `0x${v.toString(16)}` : v),
          ),
        });
        const body = (await response.json()) as { result?: string; error?: { message: string } };
        if (body.error) throw new Error(`bundler: ${body.error.message}`);
        return body.result as string;
      },
      async getUserOperationReceipt(userOpHash: string) {
        const response = await fetch(config.bundlerUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method: "mock_getUserOperationReceipt", params: [userOpHash] }),
        });
        const body = (await response.json()) as { result?: unknown };
        return (body.result ?? null) as never;
      },
      supportedEntryPoints: () => Promise.resolve([]),
    },
    receiptPollMs: 20,
  });

  session.port.onmessage = (event: MessageEvent) => {
    const req = event.data as WalletRequest;
    if (!req || typeof req.id !== "string") return;
    void (async () => {
      try {
        const result = await adapter(req);
        session.port.postMessage({ id: req.id, result });
      } catch (error) {
        log(`error: ${error instanceof Error ? error.message : String(error)}`);
        session.port.postMessage({ id: req.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
      }
    })();
  };
  session.port.start();
}, Date.now() + 10_000);
