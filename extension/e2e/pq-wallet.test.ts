/**
 * T-6.4 extension e2e: the full PQ flow with a real smart account on Anvil.
 *
 *  fixture wallet page ── sphincWalletAdapter ── mock bundler ── anvil
 *        │ (SLH-DSA signs the userOpHash)        │ (real on-chain checks)
 *  extension merges the wallet into window.ethereum; the dapp's
 *  eth_sendTransaction becomes a UserOp whose signature the REAL
 *  Wallet.sol verifies on-chain (ERC-1271 over the userOpHash, SLH-DSA-SHA2-128s),
 *  whose initCode deploys the counterfactual wallet via the beacon's
 *  construct(pubkey, flags) (CREATE2 at the predicted address), and whose
 *  ERC-7821 batch executes FROM the wallet address (storage proof).
 *
 * Mocked (and nothing else): the EntryPoint's handleOps loop — the mock
 * bundler replays the same steps the entrypoint would (factory → validate via
 * isValidSignature → execute) with anvil impersonation, and the extension's
 * approval UI is clicked through.
 */
import { test, expect, chromium, type BrowserContext, type Page } from "playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { rolldown } from "rolldown";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, keccak256, AbiCoder, concat, toBeHex, toUtf8Bytes } from "ethers";
import type { UserOperation } from "@mythdao/wallet-adapters/erc4337";
import { getUserOpHash } from "../../../wallitify/packages/adapters/src/erc4337/userop.ts";
import { encodeRedemption, NATIVE_TRANSFER_PERMISSION, type GrantedNativeTransfer } from "../../../utils/contract-api/src/core/delegation.js";
import { getAddress } from "ethers";
import type { Address } from "../../../utils/contract-api/src/core/types.js";
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(__dirname, "../dist");
const SPHINC_ROOT = path.resolve(__dirname, "../../../sphinc-wallet");

const RPC_PORT = 8546;
const RPC_URL = `http://127.0.0.1:${RPC_PORT}`;
const BUNDLER_PORT = 8547;
const BUNDLER_URL = `http://127.0.0.1:${BUNDLER_PORT}`;
const CHAIN_ID = 31337;

const FIXTURE_URL = "https://fixture-wallet.example/";
const DAPP_URL = "https://dapp.example/";
const OWNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // anvil #0 (beacon owner + tx funder)
const FUNDING_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const TARGET = "0x00000000000000000000000000000000c0ffee01"; // sstore(0, caller)
const TARGET_RUNTIME = "0x335f5500"; // CALLER, PUSH0(key), SSTORE — key on top
const ERC1271_MAGIC = "0x1626ba7e";
const ENTRYPOINT = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108";
// Minimal EntryPoint stand-in: getNonce(sender, key) returns 0. The adapter
// only calls getNonce on it; validation/execution is the mock bundler's job.
const ENTRYPOINT_STUB_RUNTIME = "0x60003560e01c6335567e1a146012575f5ffd5b5f5f5260205ff3";

const coder = AbiCoder.defaultAbiCoder();
const EXECUTE_IFACE = new Interface(["function execute(bytes32 mode, bytes executionData)"]);
const EXECUTIONS_TYPE = "(address,uint256,bytes)[]";
const VALIDATE_IFACE = new Interface([
  "function isValidSignature(bytes32 hash, bytes calldata signature) view returns (bytes4)",
]);
const CONSTRUCT_IFACE = new Interface(["function construct(bytes pubkey, uint256 flags)"]);

let anvil: ChildProcess | undefined;
let bundler: http.Server | undefined;
let context: BrowserContext | undefined;

const receipts = new Map<string, { transactionHash: string }>();
const rpcId = 1;
async function anvilRpc(method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
  });
  const body = (await response.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(`anvil ${method}: ${body.error.message}`);
  return body.result;
}

function ensureHex(value: string): string {
  return value.startsWith("0x") ? value : `0x${value}`;
}

function create2(sender: string, salt: string, initCodeHash: string): string {
  // 0xff ++ deployer(20 raw bytes) ++ salt(32) ++ keccak(initCode) — no padding.
  return "0x" + keccak256(concat(["0xff", sender.toLowerCase(), salt, initCodeHash])).slice(-40);
}

async function waitForHttp(url: string, deadline = 30_000): Promise<void> {
  for (let start = Date.now(); Date.now() - start < deadline; ) {
    try {
      await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error(`${url} never became reachable`);
}

/** The ERC-4337 v0.8 execute flow the mock bundler replays. */
const BIGINT_FIELDS = [
  "nonce", "maxFeePerGas", "maxPriorityFeePerGas",
  "callGasLimit", "verificationGasLimit", "preVerificationGas",
] as const;

async function bundleUserOperation(input: Record<string, unknown>): Promise<string> {
  // The wire format carries hex quantities; the hash function wants BigInts.
  const op = { ...input };
  for (const field of BIGINT_FIELDS) {
    const value = op[field];
    if (typeof value === "string") op[field] = BigInt(value);
  }
  const userOp = op as unknown as UserOperation;
  const userOpHash = getUserOpHash(userOp, ENTRYPOINT, BigInt(CHAIN_ID));

  // 1. Deployment-on-first-op: run the initCode's factory call (the beacon's
  //    construct(pubkey, flags)) from an impersonated spender.
  if (op.factory && op.factoryData) {
    const spender = "0x" + "77".repeat(20);
    await anvilRpc("anvil_setBalance", [spender, "0x8ac7230489e80000"]); // 10 ETH
    await anvilRpc("anvil_impersonateAccount", [spender]);
    const factoryHash = (await anvilRpc("eth_sendTransaction", [
      { from: spender, to: op.factory, data: op.factoryData },
    ])) as string;
    const factoryReceipt = await (async () => {
      for (let i = 0; i < 50; i++) {
        const receipt = (await anvilRpc("eth_getTransactionReceipt", [factoryHash])) as { status: string } | null;
        if (receipt) return receipt;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("factory receipt never arrived");
    })();
    if (factoryReceipt.status !== "0x1") {
      throw new Error(`factory call reverted (receipt status ${factoryReceipt.status})`);
    }
  }

  // 2. Validate: the REAL Wallet.sol verifies the SLH-DSA signature over the
  //    userOpHash on-chain (ERC-1271).
  const senderCode = (await anvilRpc("eth_getCode", [userOp.sender, "latest"])) as string;
  if (!senderCode || senderCode === "0x") {
    // Where does the beacon ACTUALLY deploy this pubkey? (ephemeral construct)
    const realAddress = (await anvilRpc("eth_call", [
      { to: op.factory, data: op.factoryData },
      "latest",
    ])) as string;
    throw new Error(
      `no wallet code at ${userOp.sender} after the factory step; beacon says construct() → ${realAddress}`,
    );
  }
  const callParams = {
    to: userOp.sender,
    data: VALIDATE_IFACE.encodeFunctionData("isValidSignature", [userOpHash, userOp.signature]),
  };
  const validateResponse = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [callParams, "latest"] }),
  });
  const validateBody = (await validateResponse.json()) as { result?: string; error?: { message: string; data?: string } };
  const magic = validateBody.result ?? `REVERT ${validateBody.error?.data ?? validateBody.error?.message}`;
  if (magic.slice(0, 10).toLowerCase() !== ERC1271_MAGIC) {
    throw new Error(`userOp signature rejected on-chain: isValidSignature → ${magic} (sender ${userOp.sender}, code ${senderCode.length - 2}B)`);
  }

  // 3. Execute: decode the ERC-7821 batch and run each call FROM the wallet
  //    (impersonated — msg.sender is the wallet address, exactly what
  //    handleOps would produce).
  const parsed = EXECUTE_IFACE.decodeFunctionData("execute", userOp.callData as string);
  const executions = coder.decode([EXECUTIONS_TYPE], parsed[1])[0] as Array<[string, bigint, string]>;
  await anvilRpc("anvil_impersonateAccount", [userOp.sender]);
  await anvilRpc("anvil_setBalance", [userOp.sender, "0x8ac7230489e80000"]);
  const hashes: string[] = [];
  for (const [target, value, callData] of executions) {
    const nonce = (await anvilRpc("eth_getTransactionCount", [userOp.sender, "latest"])) as string;
    const hash = (await anvilRpc("eth_sendTransaction", [
      { from: userOp.sender, to: target, value: toBeHex(value), data: callData, nonce },
    ])) as string;
    hashes.push(hash);
  }

  receipts.set(userOpHash, { transactionHash: hashes[hashes.length - 1] ?? "0x0" });
  return userOpHash;
}

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);

test.beforeAll(async () => {
  // ── Anvil ────────────────────────────────────────────────────────────────
  anvil = spawn("/opt/homebrew/bin/anvil", ["-p", String(RPC_PORT), "--silent"], { stdio: "ignore" });
  await waitForHttp(RPC_URL);

  // Target + entrypoint stubs at fixed addresses.
  await anvilRpc("anvil_setCode", [TARGET, TARGET_RUNTIME]);
  await anvilRpc("anvil_setCode", [ENTRYPOINT, ENTRYPOINT_STUB_RUNTIME]);

  // ── sphinc contracts: build, deploy the beacon, read the proxy creation code ──
  const { execFileSync } = await import("node:child_process");
  execFileSync("/opt/homebrew/bin/forge", ["build", "--quiet"], { cwd: SPHINC_ROOT, stdio: "inherit" });
  const artifact = (p: string): { bytecode: { object: string } } =>
    JSON.parse(readFileSync(path.join(SPHINC_ROOT, p), "utf8"));
  const walletProxyCreationCode = ensureHex(artifact("out/WalletProxy.sol/WalletProxy.json").bytecode.object);
  const beaconCreationCode = ensureHex(artifact("out/WalletProvider.sol/WalletProvider.json").bytecode.object);

  // Deploy the beacon directly from the artifact (forge create's CLI arg
  // counting misparses in 1.8.3) — impersonated funded OWNER.
  await anvilRpc("anvil_impersonateAccount", [OWNER]);
  await anvilRpc("anvil_setBalance", [OWNER, "0x8ac7230489e80000"]);
  const deployHash = (await anvilRpc("eth_sendTransaction", [
    { from: OWNER, data: concat([beaconCreationCode, coder.encode(["address"], [OWNER])]) },
  ])) as string;
  const deployReceipt = await (async () => {
    for (let i = 0; i < 50; i++) {
      const receipt = (await anvilRpc("eth_getTransactionReceipt", [deployHash])) as { contractAddress: string } | null;
      if (receipt) return receipt;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("beacon deploy receipt never arrived");
  })();
  const beacon = deployReceipt.contractAddress;

  // The fixture's SLH-DSA identity (deterministic from a 48-byte seed).
  const keys = slh_dsa_sha2_128s.keygen(new Uint8Array(48).fill(7));
  const secretKey = "0x" + Buffer.from(keys.secretKey).toString("hex");
  const publicKey = "0x" + Buffer.from(keys.publicKey).toString("hex");
  const predictedAddress = create2(
    beacon,
    keccak256(publicKey),
    keccak256(
      concat([
        walletProxyCreationCode,
        coder.encode(["address", "bytes"], [beacon, publicKey]),
      ]),
    ),
  );

  // ── Mock bundler ─────────────────────────────────────────────────────────
  bundler = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    res.setHeader("Access-Control-Allow-Methods", "*");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      void (async () => {
        let done = false;
        const reply = (payload: unknown): void => {
          if (done) return;
          done = true;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };
        try {
          const { method, params } = JSON.parse(raw) as { method: string; params: unknown[] };
          if (method === "mock_sendUserOperation") {
            const [op] = params as [Record<string, unknown>];
            reply({ jsonrpc: "2.0", id: 1, result: await bundleUserOperation(op) });
            return;
          }
          if (method === "mock_getUserOperationReceipt") {
            const [hash] = params as [string];
            const receipt = receipts.get(hash);
            reply({
              jsonrpc: "2.0",
              id: 1,
              result: receipt ? { success: true, receipt, userOpHash: hash } : null,
            });
            return;
          }
          reply({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: `unknown ${method}` } });
        } catch (error) {
          reply({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
        }
      })();
    });
  });
  await new Promise<void>((resolve) => bundler!.listen(BUNDLER_PORT, "127.0.0.1", resolve));

  // ── Fixture bundle (adapters + ethers + noble, browser IIFE) ─────────────
  // Minimal Buffer shim: ethers' browser ESM touches Buffer in a few util
  // paths; the fixture only needs hex/utf8/base64 conversion.
  const bufferShim = `
if (typeof globalThis.Buffer === "undefined") {
  globalThis.Buffer = class Buffer extends Uint8Array {
    constructor(input) {
      if (typeof input === "number") super(input);
      else if (input instanceof Uint8Array || input instanceof ArrayBuffer) super(input);
      else {
        const bytes = new TextEncoder().encode(String(input));
        super(bytes.length); this.set(bytes);
      }
    }
    static from(input, enc) {
      if (enc === "hex") {
        const clean = String(input).replace(/^0x/, "");
        const out = new Uint8Array(clean.length / 2);
        for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
        const b = new globalThis.Buffer(out.length); b.set(out); return b;
      }
      if (enc === "base64") {
        const bin = atob(String(input));
        const b = new globalThis.Buffer(bin.length);
        for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
        return b;
      }
      return new globalThis.Buffer(String(input));
    }
    static isBuffer(x) { return x instanceof Uint8Array; }
    toString(enc = "utf8") {
      if (enc === "base64") { let s = ""; for (const b of this) s += String.fromCharCode(b); return btoa(s); }
      if (enc === "hex") { let s = "0x"; for (const b of this) s += b.toString(16).padStart(2, "0"); return s; }
      return new TextDecoder().decode(this);
    }
  };
}
`;
  const fixtureBuilder = await rolldown({
    input: path.join(__dirname, "fixture-wallet-entry.ts"),
    platform: "browser",
    define: { "process.env.NODE_ENV": '"production"' }, // supported at runtime; missing from 1.2.x types
  } as Parameters<typeof rolldown>[0]);
  const fixtureOut = await fixtureBuilder.generate({
    format: "iife",
    banner: bufferShim,
  });
  const fixtureCode = fixtureOut.output[0]!.code;

  // ── Chromium with the extension ──────────────────────────────────────────
  context = await chromium.launchPersistentContext("", {
    headless: false,
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      "--headless=new",
      "--no-first-run",
    ],
  });

  // Same-origin proxies: the https fixture page cannot reach 127.0.0.1
  // directly (Private Network Access), so the page's RPC and bundler calls go
  // through route interception.
  await context.route("https://fixture-wallet.example/rpc", async (route) => {
    const request = route.request();
    const response = await fetch(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: request.postData() ?? "{}",
    });
    await route.fulfill({ contentType: "application/json", body: await response.text() });
  });
  await context.route("https://fixture-wallet.example/bundler", async (route) => {
    const request = route.request();
    const response = await fetch(BUNDLER_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: request.postData() ?? "{}",
    });
    await route.fulfill({ contentType: "application/json", body: await response.text() });
  });

  const fixtureConfig = JSON.stringify({
    rpcUrl: "https://fixture-wallet.example/rpc",
    bundlerUrl: "https://fixture-wallet.example/bundler",
    chainId: CHAIN_ID,
    beaconAddress: beacon,
    predictedAddress,
    secretKey,
    publicKey,
    implementation: getAddress(`0x${String(await anvilRpc("eth_call", [{ to: beacon, data: "0x5c60da1b" }, "latest"])).slice(-40)}`),
  });
  const [worker] = context.serviceWorkers();
  await (worker ?? await context.waitForEvent("serviceworker")).evaluate(async (chainId) => {
    const chrome = (globalThis as unknown as { chrome: { storage: { sync: { set(value: unknown): Promise<void> } } } }).chrome;
    await chrome.storage.sync.set({ config: { chainId } });
  }, CHAIN_ID);
  await context.route(FIXTURE_URL, async (route) => {
    await route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><title>fixture wallet</title></head>
<body><script>window.__fixture = ${fixtureConfig};</script>
<script>${fixtureCode}</script></body></html>`,
    });
  });
  await context.route(DAPP_URL, async (route) => {
    await route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><title>dapp</title></head>
<body><script>
window.__results = {};
function run() {
  if (!window.ethereum) return setTimeout(run, 25);
  window.__provider = window.ethereum;
  window.__ready = true;
}
run();
</script></body></html>`,
    });
  });

  // Click through every approval popup the extension raises.
  context.on("page", (page) => {
    void (async () => {
      try {
        await page.waitForLoadState("domcontentloaded", { timeout: 10_000 });
        for (const label of ["Connect", "Approve"]) {
          try {
            await page.getByRole("button", { name: label }).first().click({ timeout: 8_000 });
            return;
          } catch {
            // try the next label
          }
        }
      } catch {
        // not an approval page
      }
    })();
  });
});

test.afterAll(async () => {
  await context?.close();
  bundler?.close();
  anvil?.kill();
});

test("PQ wallet: counterfactual deploy-on-first-op, on-chain SLH-DSA validation, 7821 execution from the wallet", async () => {
  // 1. The fixture registers with the extension.
  const walletPage: Page = await context!.newPage();
  walletPage.on("pageerror", (e) => console.log("[fixture pageerror]", e.message.slice(0, 200)));
  walletPage.on("requestfailed", (r) => console.log("[fixture reqfail]", r.url().slice(0, 80), r.failure()?.errorText));
  walletPage.on("console", (m) => { if (m.type() === "error") console.log("[fixture console-err]", m.text().slice(0, 160)); });
  walletPage.on("console", (m) => console.log("[fixture console]", m.type(), m.text().slice(0, 160)));
  walletPage.on("dialog", (dialog) => {
    if (dialog.message().includes("Origin: https://dapp.example")) void dialog.accept();
    else void dialog.dismiss();
  });
  await walletPage.goto(FIXTURE_URL);
  await walletPage.waitForFunction(
    () => (window as unknown as { __walletId?: string })["__walletId"] !== undefined,
    undefined,
    { timeout: 20_000 },
  );

  // The wallet is counterfactual: no code before the first operation.
  const predicted = (await walletPage.evaluate(
    () => (window as unknown as { __fixture?: { predictedAddress: string } })["__fixture"]?.predictedAddress,
  )) as string;
  expect(predicted).toMatch(/^0x[0-9a-fA-F]{40}$/);
  expect(await anvilRpc("eth_getCode", [predicted, "latest"])).toBe("0x");

  // 2. The dapp connects.
  const dappPage: Page = await context!.newPage();
  await dappPage.goto(DAPP_URL);
  await dappPage.waitForFunction(() => (window as unknown as { __ready?: boolean })["__ready"] === true, undefined, {
    timeout: 15_000,
  });
  const request = <T>(method: string, params: unknown[] = []): Promise<T> =>
    dappPage.evaluate(
      ({ method, params }) =>
        (window as unknown as {
          __provider: { request(a: { method: string; params?: unknown[] }): Promise<unknown> };
        })["__provider"].request({ method, params }),
      { method, params },
    ) as Promise<T>;

  const accounts = (await request<string[]>("eth_requestAccounts")) as string[];
  expect(accounts.map((a) => a.toLowerCase())).toEqual([predicted.toLowerCase()]);

  // 3. sendTransaction: routed as a UserOp; the mock bundler enforces the
  //    on-chain signature check before executing.
  await request("eth_sendTransaction", [
    { from: predicted, to: TARGET, value: "0x0", data: "0x" },
  ]);
  await walletPage.waitForFunction(
    () => ((window as unknown as { __fixtureLog?: string[] })["__fixtureLog"] ?? []).some((l) => l.startsWith("signed")),
    undefined,
    { timeout: 30_000 },
  );

  // 4. On-chain effects: the wallet was deployed at the predicted address and
  //    the call executed FROM it (the target recorded msg.sender).
  const code = (await anvilRpc("eth_getCode", [predicted, "latest"])) as string;
  expect(code.length).toBeGreaterThan(2);
  const stored = (await anvilRpc("eth_getStorageAt", [TARGET, "0x0", "latest"])) as string;
  expect("0x" + stored.slice(-40).toLowerCase()).toBe(predicted.toLowerCase());

  // 5. ERC-1271 personal_sign: the returned SLH-DSA signature verifies on-chain.
  const message = "0x" + "ab".repeat(32);
  const signature = (await request<string>("personal_sign", [message, predicted])) as string;
  // personal_sign semantics: EIP-191 over the 32-byte message.
  const messageBytes = new Uint8Array(Buffer.from(message.slice(2), "hex"));
  const digest = keccak256(
    concat([toUtf8Bytes(`\x19Ethereum Signed Message:\n${messageBytes.length}`), messageBytes]),
  );
  const magic = (await anvilRpc("eth_call", [
    { to: predicted, data: VALIDATE_IFACE.encodeFunctionData("isValidSignature", [digest, signature]) },
    "latest",
  ])) as string;
  expect(magic.slice(0, 10).toLowerCase()).toBe(ERC1271_MAGIC);

  const [, session, recipient] = (await anvilRpc("eth_accounts")) as Address[];
  const block = await anvilRpc("eth_getBlockByNumber", ["latest", false]) as { timestamp: string };
  const [grant] = await request<GrantedNativeTransfer[]>("wallet_requestExecutionPermissions", [{
    from: predicted, to: session, chainId: "0x7a69",
    permission: { type: NATIVE_TRANSFER_PERMISSION, isAdjustmentAllowed: false, data: { recipient, allowance: "0x64" } },
    rules: [{ type: "expiry", data: { timestamp: Number(BigInt(block.timestamp)) + 600 } }],
  }]);
  expect(grant?.from.toLowerCase()).toBe(predicted.toLowerCase());
  await walletPage.close();
  const redemption = { from: session, to: grant!.delegationManager, data: encodeRedemption([{ context: grant!.context,
    calls: [{ target: recipient!, value: 1n, data: "0x" }],
  }]) };
  await anvilRpc("eth_call", [redemption, "latest"]);
  const nonce = await anvilRpc("eth_getTransactionCount", [session, "latest"]);
  const hash = await anvilRpc("eth_sendTransaction", [{ ...redemption, nonce }]);
  await expect.poll(() => anvilRpc("eth_getTransactionReceipt", [hash])).toMatchObject({ status: "0x1" });
  const reopened = await context!.newPage();
  reopened.on("dialog", (dialog) => void dialog.accept());
  await reopened.goto(FIXTURE_URL);
  await expect.poll(() => request<string[]>("eth_accounts")).toContain(predicted.toLowerCase());
  expect(await request("wallet_revokeExecutionPermission", [{ permissionContext: grant!.context }])).toBeNull();
  await expect(anvilRpc("eth_call", [redemption, "latest"])).rejects.toThrow();
});
