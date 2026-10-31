/**
 * T-8.10 e2e: the context-funding loop through the wallitify extension on Anvil.
 *
 *   dapp page ── window.ethereum ── extension ── built-in AutoLift Cell wallet
 *      │ wallitify_passkeyAssertion (CDP virtual authenticator, page origin)
 *      │ userOps via cellAdapter → mock bundler (deploy + on-chain 1271 + execute)
 *      └─ Store.requestFunds advances gas; the host prover executes the guest
 *         (passkey + RA + text claims + policy-zero verified in the zkVM);
 *         applyActionsZK settles the extern statement (MockOOV3) and pays
 *         refund+reward from the Store's ERC20 holdings. The dispute variant
 *         proves the ordering guard (resolved-false ⇒ revert, then sweep).
 */
import { test, expect, chromium, type BrowserContext, type Page } from "playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { Interface, AbiCoder, toBeHex } from "ethers";
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
import { getUserOpHash, type UserOperation } from "../../../wallitify/packages/adapters/src/erc4337/userop.ts";
import {
  encodeFundsDataV2,
  fundingRequestIdV2,
  passkeyChallenge,
  renderStatementTemplate,
  keccak256 as v2Keccak,
} from "../../../utils/contract-api/src/funds-data-v2.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(__dirname, "../dist");
const AUTOLIFT_ROOT = path.resolve(__dirname, "../../../autolift");

const RPC_PORT = 8546;
// Policy-in-data (plan §2.4 revision): the policy is a 50-byte document Merkle-proven
/// to a root registered per policyId; the e2e uses a single-leaf tree (root = leaf).
const POLICY_ID = ("0x" + "42".repeat(32)) as `0x${string}`;
function policyDocBytes(): string {
  // maxAdvance(16) | maxRefund(16) | maxReward(16) | minClaims u8 | requireKinds u8
  const b = Buffer.alloc(50);
  const put = (off: number, v: bigint) => {
    let x = v;
    for (let i = 15; i >= 0; i--) { b[off + i] = Number(x & 0xffn); x >>= 8n; }
  };
  put(0, 5_000_000_000_000_000n); // maxAdvance 0.005 ETH
  put(16, 10_000n); // maxRefund
  put(32, 10_000n); // maxReward
  b[48] = 2; // minClaims: text + extern
  b[49] = 0x09; // require kinds 0x01 (text) and 0x04 (extern)
  return "0x" + b.toString("hex");
}
const RPC_URL = `http://127.0.0.1:${RPC_PORT}`;
const BUNDLER_PORT = 8547;
const PROVER_PORT = 8944;
const BUNDLER_URL = `http://127.0.0.1:${BUNDLER_PORT}`;
const CHAIN_ID = 31337;
const DAPP_URL = "https://dapp.example/";
const RP_ID = "dapp.example";

const FUNDER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // anvil #0
const COIN_OWNER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // anvil #1
const RA_ADDR = "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720"; // anvil #9 (guest's dev RA)
const ENTRYPOINT = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108";
const ENTRYPOINT_STUB_RUNTIME = "0x60003560e01c6335567e1a146012575f5ffd5b5f5f5260205ff3";
const ERC1271_MAGIC = "0x1626ba7e";
const BOND = 320n; // fee = bond >> 5 = 10

const coder = AbiCoder.defaultAbiCoder();
const EXECUTIONS_TYPE = "(address,uint256,bytes)[]";
const EXECUTE_IFACE = new Interface(["function execute(bytes32 mode, bytes executionData)"]);
const STORE_IFACE = new Interface([
  "function _initialize(address owner)",
  "function setFundingCore(address core)",
  "function newCellProxy(bytes pubkey) returns (address)",
  "function setConfig(address verifier, bytes32 imageId, address oov3)",
  "function setFundingCaps(uint128 a, uint128 b, uint128 c)",
  "function requestFunds(address cell, bytes fundsData)",
  "function proposeExterns(bytes externs, address coinOwner)",
  "function applyActionsZK(bytes journal, address coinOwner, bytes proof, bool steel)",
  "function setApplyCore(address core)",
  "function registerPolicy(bytes32 policyId, bytes32 root)",
  "function setSteelConfigId(bytes32 configId)",
  "function sweepExpired(bytes32 id)",
  "function fundingCore() view returns (address)",
]);
const CORE_IFACE = new Interface([
  "function obligationOf(bytes32 id) view returns (tuple(address cell, tuple(uint128 advance, address coin, uint128 refund, uint128 reward, uint64 expirySeconds, bytes32 policyId, uint64 nonce) policy, uint64 requestedAt, uint8 status))",
]);
const COIN_IFACE = new Interface([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);
const VALIDATE_IFACE = new Interface([
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
]);
const OOV3_IFACE = new Interface([
  "function disputeAssertion(bytes32 id)",
  "function setNextResult(bool r)",
  "function setLiveness(uint64 l)",
  "function nextId() view returns (uint256)",
]);
const CELL_IFACE = new Interface(["function requestFunds(bytes fundsData)"]);

let anvil: ChildProcess | undefined;
let bundler: http.Server | undefined;
let prover: ChildProcess | undefined;
let context: BrowserContext | undefined;
let extensionId = "";

let storeAddr = "";
let coinAddr = "";
let oov3Addr = "";
let cellPubkeyHex = ""; // the built-in wallet's SLH-DSA pubkey (passkey user binding)

const receipts = new Map<string, unknown>();

async function anvilRpc(method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await response.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(`anvil ${method}: ${body.error.message}`);
  return body.result;
}

function artifact(rel: string): string {
  const j = JSON.parse(readFileSync(path.join(AUTOLIFT_ROOT, rel), "utf8"));
  const obj = j.bytecode.object;
  return obj.startsWith("0x") ? obj : "0x" + obj;
}

async function sendTx(from: string, to: string | null, data: string, value = "0x0"): Promise<string> {
  const hash = (await anvilRpc("eth_sendTransaction", [
    { from, ...(to ? { to } : {}), data, value },
  ])) as string;
  for (let i = 0; i < 50; i++) {
    const receipt = (await anvilRpc("eth_getTransactionReceipt", [hash])) as { status?: string } | null;
    if (receipt) {
      if (receipt.status !== "0x1") throw new Error(`tx reverted: ${hash} (${data.slice(0, 42)}…)`);
      return hash;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("receipt timeout");
}

async function deploy(creation: string, args = ""): Promise<string> {
  await anvilRpc("anvil_impersonateAccount", [FUNDER]);
  const hash = await sendTx(FUNDER, null, creation + args.slice(2));
  await anvilRpc("anvil_stopImpersonatingAccount", [FUNDER]);
  const receipt = (await anvilRpc("eth_getTransactionReceipt", [hash])) as { contractAddress: string };
  return receipt.contractAddress;
}

async function callFrom(from: string, to: string, data: string): Promise<string> {
  await anvilRpc("anvil_impersonateAccount", [from]);
  const hash = await sendTx(from, to, data);
  await anvilRpc("anvil_stopImpersonatingAccount", [from]);
  return hash;
}

async function ethCall(to: string, data: string): Promise<string> {
  return (await anvilRpc("eth_call", [{ to, data }, "latest"])) as string;
}

// ---------------------------------------------------------------------------
// Mock bundler (mirrors T-6.4): deploy via factory → on-chain 1271 → execute
// ---------------------------------------------------------------------------

const BIGINT_FIELDS = [
  "nonce", "maxFeePerGas", "maxPriorityFeePerGas",
  "callGasLimit", "verificationGasLimit", "preVerificationGas",
] as const;

async function bundleUserOperation(input: Record<string, unknown>): Promise<string> {
  const op = { ...input };
  for (const field of BIGINT_FIELDS) {
    const value = op[field];
    if (typeof value === "string") op[field] = BigInt(value);
  }
  const userOp = op as unknown as UserOperation;
  const userOpHash = getUserOpHash(userOp, ENTRYPOINT, BigInt(CHAIN_ID));

  // 1. Counterfactual deploy: Store.newCellProxy(pubkey), permissionless.
  if (op.factory && op.factoryData) {
    await callFrom(FUNDER, op.factory as string, op.factoryData as string);
  }
  const code = (await anvilRpc("eth_getCode", [userOp.sender, "latest"])) as string;
  if (!code || code === "0x") throw new Error(`no cell code at ${userOp.sender} after factory call`);

  // 2. Real on-chain ERC-1271 (SLH-DSA over the userOpHash).
  const magic = await ethCall(
    userOp.sender,
    VALIDATE_IFACE.encodeFunctionData("isValidSignature", [userOpHash, userOp.signature]),
  );
  if (magic.slice(0, 10).toLowerCase() !== ERC1271_MAGIC)
    throw new Error(`on-chain SLH-DSA validation failed: ${magic}`);

  // 3. Execute the ERC-7821 batch FROM the cell (impersonated).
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
    let receipt: { status?: string } | null = null;
    for (let i = 0; i < 50 && !receipt; i++) {
      receipt = (await anvilRpc("eth_getTransactionReceipt", [hash])) as { status?: string } | null;
      if (!receipt) await new Promise((r) => setTimeout(r, 100));
    }
    if (!receipt || receipt.status !== "0x1") {
      const est = await anvilRpc("eth_estimateGas", [
        { from: userOp.sender, to: target, value: toBeHex(value), data: callData },
      ]).catch((e: unknown) => String(e));
      throw new Error(`inner call reverted: ${hash} → ${target}; est: ${est}`);
    }
    hashes.push(hash);
  }
  await anvilRpc("anvil_stopImpersonatingAccount", [userOp.sender]);
  receipts.set(userOpHash, { transactionHash: hashes[hashes.length - 1] ?? "0x0" });
  return userOpHash;
}

function startBundler(): void {
  bundler = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      void (async () => {
        res.setHeader("Access-Control-Allow-Origin", "*");
        const reply = (result: unknown, id: unknown) =>
          res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        const fail = (message: string, id: unknown) =>
          res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }));
        try {
          const msg = JSON.parse(body) as { method: string; params: unknown[]; id: number };
          if (msg.method === "eth_estimateUserOperationGas") {
            // The adapter applies the SLH-DSA gas floors after estimation.
            reply(
              {
                callGasLimit: "0x100000",
                verificationGasLimit: "0x100000",
                preVerificationGas: "0x10000",
              },
              msg.id,
            );
            return;
          }
          if (msg.method === "eth_sendUserOperation") {
            const opHash = await bundleUserOperation(msg.params[0] as Record<string, unknown>);
            reply(opHash, msg.id);
            return;
          }
          if (msg.method === "eth_getUserOperationReceipt") {
            const stored = receipts.get(msg.params[0] as string) as { transactionHash: string } | undefined;
            reply({
              userOpHash: msg.params[0],
              sender: "0x0",
              nonce: "0x0",
              actualGasCost: "0x0",
              actualGasUsed: "0x0",
              success: true,
              logs: [],
              receipt: stored ?? { transactionHash: "0x0", status: "0x1" },
            }, msg.id);
            return;
          }
          fail(`unknown method ${msg.method}`, msg.id);
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err), 0);
        }
      })();
    });
  });
  bundler.listen(BUNDLER_PORT);
}

// ---------------------------------------------------------------------------

async function clickApproval(ctx: BrowserContext, buttonName: string): Promise<void> {
  const page = await ctx.waitForEvent("page", { timeout: 20_000 });
  await page.waitForLoadState("domcontentloaded");
  await page.getByRole("button", { name: buttonName }).click({ timeout: 20_000 });
}

async function dappRequest(page: Page, method: string, params: unknown[], approveAs?: string): Promise<unknown> {
  const evalPromise = page.evaluate(
    ([m, p]) =>
      (window as never as { ethereum: { request(a: { method: string; params: unknown[] }): Promise<unknown> } })[
        "ethereum"
      ].request({ method: m as string, params: p as unknown[] }),
    [method, params] as const,
  );
  if (approveAs) await clickApproval(context!, approveAs);
  return evalPromise;
}

/** The built-in wallet's SLH-DSA pubkey, via its seed in extension storage. */
async function readAutoliftPubkey(ctx: BrowserContext): Promise<string> {
  const options = await ctx.newPage();
  await options.goto(`chrome-extension://${extensionId}/src/ui/options/options.html`);
  const seedHex = await options.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        let tries = 0;
        const poll = () =>
          chrome.storage.local.get("autolift.slhdsa.seed", (r) => {
            const seed = r["autolift.slhdsa.seed"] as string | undefined;
            if (seed) return resolve(seed);
            if (++tries > 40) return reject(new Error("autolift wallet never seeded (registration failed?)"));
            setTimeout(poll, 250);
          });
        poll();
      }),
  );
  await options.close();
  const seed = new Uint8Array(Buffer.from(seedHex.slice(2), "hex"));
  return "0x" + Buffer.from(slh_dsa_sha2_128s.keygen(seed).publicKey).toString("hex");
}

interface FundingFlowOpts {
  nonce: bigint;
  dispute?: boolean;
}

test.describe.configure({ mode: "serial" });
test.setTimeout(300_000);

test.beforeAll(async () => {
  anvil = spawn("/opt/homebrew/bin/anvil", ["-p", String(RPC_PORT), "--silent"]);
  await new Promise((r) => setTimeout(r, 1500));
  await anvilRpc("anvil_setCode", [ENTRYPOINT, ENTRYPOINT_STUB_RUNTIME]);

  coinAddr = await deploy(artifact("out/MockERC20.sol/MockERC20.json"));
  oov3Addr = await deploy(
    artifact("out/MockOOV3.sol/MockOOV3.json"),
    coder.encode(["address", "uint256"], [coinAddr, BOND]),
  );
  const verifierAddr = await deploy(artifact("out/MockRiscZeroVerifier.sol/MockRiscZeroVerifier.json"));
  const storeImpl = await deploy(artifact("out/Store.sol/Store.json"));
  storeAddr = await deploy(
    artifact("out/StoreProxy.sol/StoreProxy.json"),
    coder.encode(["address", "address"], [storeImpl, FUNDER]),
  );
  const coreAddr = await deploy(
    artifact("out/FundingCore.sol/FundingCore.json"),
    coder.encode(["address"], [storeAddr]),
  );
  coreAddrHex = coreAddr;
  await sendTx(FUNDER, storeAddr, STORE_IFACE.encodeFunctionData("setConfig", [verifierAddr, "0x" + "00".repeat(31) + "01", oov3Addr]));
  await sendTx(FUNDER, storeAddr, STORE_IFACE.encodeFunctionData("setFundingCore", [coreAddr]));
  const applyCoreAddr = await deploy(artifact("out/ApplyCore.sol/ApplyCore.json"));
  await sendTx(FUNDER, storeAddr, STORE_IFACE.encodeFunctionData("setApplyCore", [applyCoreAddr]));
  // The Steel chain-config digest for anvil (chain 31337, Prague).
  const cfgId = spawnSync(
    "cargo",
    ["run", "-q", "-p", "batch-proof-host", "--", "steel-config-id", "--chain-id", "31337", "--spec", "prague"],
    { cwd: AUTOLIFT_ROOT, timeout: 120_000 },
  );
  expect(cfgId.status, cfgId.stderr?.toString()).toBe(0);
  await sendTx(FUNDER, storeAddr, STORE_IFACE.encodeFunctionData("setSteelConfigId", [cfgId.stdout.toString().trim()]));
  await sendTx(FUNDER, storeAddr, STORE_IFACE.encodeFunctionData("setFundingCaps", [50000000000000000n, 200000000000000000n, 10000n]));
  // Register the e2e policy: root = keccak256(policyId ‖ policyDoc) (single-leaf tree).
  const { keccak256: keccak256_ } = await import("ethers");
  const policyRoot = keccak256_(POLICY_ID + policyDocBytes().slice(2));
  await sendTx(FUNDER, storeAddr, STORE_IFACE.encodeFunctionData("registerPolicy", [POLICY_ID, policyRoot]));
  await anvilRpc("anvil_setBalance", [storeAddr, "0xde0b6b3a7640000"]); // 1 ETH float
  await callFrom(FUNDER, coinAddr, COIN_IFACE.encodeFunctionData("mint", [storeAddr, 1_000_000n]));
  await callFrom(FUNDER, coinAddr, COIN_IFACE.encodeFunctionData("mint", [COIN_OWNER, 10_000n]));
  // Instant statement liveness for the main flow (the dispute test sets its own).
  await sendTx(FUNDER, oov3Addr, OOV3_IFACE.encodeFunctionData("setLiveness", [0]));

  startBundler();

  // The remote prover/submitter: batches prove requests into one guest execution and
  // submits the apply server-side (dev mode: execute-only, dummy seal — the mock
  // verifier accepts it). Submits from anvil #2 (derived from the default mnemonic).
  const { HDNodeWallet: HD2, Mnemonic: Mn2 } = await import("ethers");
  const submitKey = HD2.fromMnemonic(
    Mn2.fromPhrase("test test test test test test test test test test test junk"),
    "m/44'/60'/0'/0/2",
  ).privateKey;
  prover = spawn(
    "cargo",
    [
      "run", "-q", "-p", "batch-proof-host", "--", "serve",
      "--port", String(PROVER_PORT),
      "--rpc", RPC_URL,
      "--store", storeAddr,
      "--submit-key", submitKey,
      "--coin-owner", COIN_OWNER,
      "--dev",
      "--batch-window-ms", "500",
    ],
    { cwd: AUTOLIFT_ROOT },
  );
  // Wait for OUR server (a stale prover squatting on the port answers with the wrong
  // store — retry until the fresh one is up).
  for (let i = 0; ; i++) {
    try {
      const health = (await (await fetch(`http://127.0.0.1:${PROVER_PORT}/health`)).json()) as { ok?: boolean; store?: string };
      if (health.ok && health.store === storeAddr.slice(2).toLowerCase()) break;
    } catch { /* not up yet */ }
    if (i > 120) throw new Error("prover never came up (or a stale one holds the port)");
    await new Promise((r) => setTimeout(r, 500));
  }

  context = await chromium.launchPersistentContext("", {
    headless: false,
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      "--headless=new",
      "--no-first-run",
    ],
  });
  let bg = context.serviceWorkers()[0];
  if (!bg) bg = await context.waitForEvent("serviceworker");
  extensionId = new URL(bg.url()).host;
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/src/ui/options/options.html`);
  await options.evaluate(
    ([rpcUrl, chainId, store, bundlerUrl]) =>
      chrome.runtime.sendMessage({
        kind: "setConfig",
        patch: {
          rpcUrl,
          chainId,
          autoliftStore: store,
          bundlers: { [String(chainId)]: { url: bundlerUrl } },
        },
      }),
    [RPC_URL, CHAIN_ID, storeAddr, BUNDLER_URL] as const,
  );
  await options.close();
  await new Promise((r) => setTimeout(r, 750)); // registration runs inside setConfig
  cellPubkeyHex = await readAutoliftPubkey(context);

  // The dapp page (route-fulfilled; the stub injects window.ethereum).
  await context.route(DAPP_URL, async (route) => {
    await route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><html><head><title>dapp</title></head><body></body></html>",
    });
  });
});

test.afterAll(async () => {
  prover?.kill();
  await context?.close();
  bundler?.close();
  anvil?.kill();
});

interface PreparedUser {
  cell: string;
  requestId: string;
  opJson: Record<string, unknown>;
  steelCell: string;
  steelSig: { addr: string; digest: string; sig: string; contract: boolean };
}

async function raSign(digest: string): Promise<string> {
  // anvil's eth_sign applies the EIP-191 prefix; the on-chain CheckSig wants a raw
  // digest signature — sign with the derived dev key (anvil default mnemonic #9).
  const { HDNodeWallet, Mnemonic } = await import("ethers");
  const raKey = HDNodeWallet.fromMnemonic(
    Mnemonic.fromPhrase("test test test test test test test test test test test junk"),
    "m/44'/60'/0'/0/9",
  );
  expect(raKey.address).toBe(RA_ADDR);
  return raKey.signingKey.sign(digest).serialized;
}

/**
 * Prepare one user's funding request: envelope → extern proposal → requestFunds →
 * passkey enrollment + ceremony → RA signature → the guest input op. With
 * viaExtension the cell is the built-in wallet's (userOp through the extension);
 * otherwise the cell is created and driven spec-side (second batch user).
 */
async function prepareUser(
  page: Page,
  opts: { nonce: bigint; cell?: string; pubkeyHex?: string; dispute?: boolean | undefined },
): Promise<PreparedUser> {
  let cell = opts.cell;
  let pubkeyHex = opts.pubkeyHex;
  if (!cell || !pubkeyHex) {
    // Spec-side user: fresh SLH-DSA keypair, counterfactual cell, direct deploy.
    const seed = new Uint8Array(48).map((_, i) => (opts.nonce === 0n ? 0 : (i * 7 + Number(opts.nonce)) & 0xff));
    pubkeyHex = "0x" + Buffer.from(slh_dsa_sha2_128s.keygen(seed).publicKey).toString("hex");
    const { predictCellAddress } = await import("../../../wallitify/packages/adapters/src/erc4337/pq-wallet.ts");
    const { CELL_PROXY_CREATION_CODE } = await import("../src/background/autolift-artifacts.ts");
    cell = predictCellAddress(storeAddr, pubkeyHex, CELL_PROXY_CREATION_CODE);
    await sendTx(FUNDER, storeAddr, STORE_IFACE.encodeFunctionData("newCellProxy", [pubkeyHex]));
    await anvilRpc("anvil_setBalance", [cell, toBeHex(10n ** 18n)]);
  }

  // The funding statement (v2 envelope): advance 0.002, refund 1000 + reward 500 in
  // the coin, one in-ZK text claim, one optimistic-bound extern statement.
  const policy = {
    advance: 2_000_000_000_000_000n,
    coin: coinAddr as `0x${string}`,
    refund: 1000n,
    reward: 500n,
    expirySeconds: 600n,
    policyId: POLICY_ID,
    nonce: opts.nonce,
  };
  const content = new TextEncoder().encode("order total: 42.00");
  const contentDigest = ("0x" + createHash("sha256").update(content).digest("hex")) as `0x${string}`;
  // Statements are one-shot registered; vary the hash per user/test.
  const externHash = ("0x" + opts.nonce.toString(16).padStart(64, "9")) as `0x${string}`;
  const fundsData = encodeFundsDataV2({
    rpId: RP_ID,
    policy,
    claims: [
      {
        kind: 0x01,
        origin: "https://dapp.example",
        contentDigest,
        checks: [{ tag: 1, substring: "0x746f74616c" }], // contains "total"
      },
      { kind: 0x04, templateId: 1, params: externHash }, // bitcoin block statement
    ],
    ops: "0x",
  });
  const requestId = fundingRequestIdV2(cell as `0x${string}`, opts.nonce, fundsData);
  const challenge = passkeyChallenge(requestId, RP_ID);

  // Propose the extern statement (coinOwner posts the bond).
  const stmt = renderStatementTemplate(1, externHash);
  await callFrom(COIN_OWNER, coinAddr, COIN_IFACE.encodeFunctionData("approve", [storeAddr, BOND]));
  const stmtBytes = Buffer.from(stmt, "utf8");
  const externs = "0x01" + stmtBytes.length.toString(16).padStart(8, "0") + stmtBytes.toString("hex");
  const assertionId = "0x" + (await ethCall(oov3Addr, OOV3_IFACE.encodeFunctionData("nextId", []))).slice(-2).padStart(64, "0");
  await callFrom(COIN_OWNER, storeAddr, STORE_IFACE.encodeFunctionData("proposeExterns", [externs, COIN_OWNER]));
  if (opts.dispute) {
    await sendTx(FUNDER, oov3Addr, OOV3_IFACE.encodeFunctionData("disputeAssertion", [assertionId]));
    await sendTx(FUNDER, oov3Addr, OOV3_IFACE.encodeFunctionData("setNextResult", [false]));
  }

  // The funding request: the cell self-calls requestFunds; the advance lands.
  const rfData = CELL_IFACE.encodeFunctionData("requestFunds", [fundsData]);
  if (opts.cell) {
    const txHash = (await dappRequest(
      page,
      "eth_sendTransaction",
      [{ from: cell, to: cell, data: rfData }],
      "Approve",
    )) as string;
    expect(txHash).toBeTruthy();
  } else {
    // Spec-side user: the bundler's inner-execution path, direct.
    await anvilRpc("anvil_impersonateAccount", [cell]);
    await sendTx(cell!, cell!, rfData);
    await anvilRpc("anvil_stopImpersonatingAccount", [cell]);
  }
  const ob0 = await ethCall(coreAddr(), CORE_IFACE.encodeFunctionData("obligationOf", [requestId]));
  expect(BigInt("0x" + ob0.slice(-2))).toBe(0n); // Open

  // Passkey enrollment + funding ceremony. The extension path routes through
  // wallitify_passkeyAssertion (approval UI); the spec-side path runs the page's own
  // WebAuthn (the virtual authenticator is attached to the page either way).
  let enrollment: { credentialId: string; publicKeyX: string; publicKeyY: string };
  let assertion: {
    credentialId: string;
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string | null;
  };
  if (opts.cell) {
    enrollment = (await dappRequest(
      page,
      "wallitify_passkeyAssertion",
      [{ rpId: RP_ID, challenge, mode: "create" }],
      "Approve",
    )) as typeof enrollment;
    assertion = (await dappRequest(
      page,
      "wallitify_passkeyAssertion",
      [{ rpId: RP_ID, challenge, mode: "get", allowCredentials: [enrollment.credentialId] }],
      "Approve",
    )) as typeof assertion;
  } else {
    const ceremony = await page.evaluate(
      async ({ rpId, challengeHex, userIdHex, name }) => {
        const unhex = (h: string) => new Uint8Array(h.match(/../g)!.map((b) => parseInt(b, 16)));
        const toHex = (buf: ArrayBuffer | Uint8Array | null) =>
          buf ? "0x" + Array.from(new Uint8Array(buf as ArrayBuffer)).map((b) => b.toString(16).padStart(2, "0")).join("") : null;
        const created = (await navigator.credentials.create({
          publicKey: {
            challenge: unhex(challengeHex),
            rp: { id: rpId, name: rpId },
            user: { id: unhex(userIdHex), name, displayName: name },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }],
            authenticatorSelection: {
              residentKey: "required",
              userVerification: "required",
              authenticatorAttachment: "platform",
            },
            attestation: "none",
          },
        })) as PublicKeyCredential;
        const pk = new Uint8Array((created.response as AuthenticatorAttestationResponse).getPublicKey()!);
        const point = pk.slice(pk.length - 65); // SPKI DER ends with the point
        const got = (await navigator.credentials.get({
          publicKey: {
            challenge: unhex(challengeHex),
            rpId,
            allowCredentials: [{ type: "public-key", id: created.rawId }],
            userVerification: "required",
          },
        })) as PublicKeyCredential;
        const resp = got.response as AuthenticatorAssertionResponse;
        return {
          credentialId: toHex(created.rawId)!,
          publicKeyX: toHex(point.slice(1, 33))!,
          publicKeyY: toHex(point.slice(33, 65))!,
          clientDataJSON: toHex(resp.clientDataJSON)!,
          authenticatorData: toHex(resp.authenticatorData)!,
          signature: toHex(resp.signature)!,
          userHandle: toHex(resp.userHandle),
        };
      },
      { rpId: RP_ID, challengeHex: challenge.slice(2), userIdHex: pubkeyHex!.slice(2), name: `user-${opts.nonce}` },
    );
    enrollment = ceremony;
    assertion = ceremony;
  }

  // RA registration signature (dev RA = anvil #9).
  const raDigest = v2Keccak(
    ("0x" +
      enrollment.credentialId.slice(2) +
      pubkeyHex!.slice(2) +
      cell!.slice(2).toLowerCase()) as `0x${string}`,
  );
  const credSigFixed = await raSign(raDigest);

  return {
    cell: cell!,
    requestId,
    opJson: {
      op: "respondV2",
      user: cell,
      funds_data: fundsData,
      claim_contents: ["0x" + Buffer.from(content).toString("hex")],
      cred: {
        id: enrollment.credentialId,
        user_id: pubkeyHex,
        pubkey_x: enrollment.publicKeyX,
        pubkey_y: enrollment.publicKeyY,
      },
      cred_sig: credSigFixed,
      response: {
        client_data_json: assertion.clientDataJSON,
        authenticator_data: assertion.authenticatorData,
        signature: assertion.signature,
        user_handle: assertion.userHandle ?? null,
        credential_id: assertion.credentialId,
      },
    },
    steelCell: cell!,
    steelSig: { addr: RA_ADDR, digest: raDigest, sig: credSigFixed, contract: false },
  };
}

let coreAddrHex = "";
function coreAddr(): string {
  return coreAddrHex;
}

/** One server-side batch for all users: each user's ops POST to the prover
 *  concurrently; the server merges them into one guest execution and submits the
 *  apply on-chain. Returns the shared journal + tx hash. */
async function runBatch(users: PreparedUser[]): Promise<{ journal: string; txHash: string }> {
  const results = await Promise.all(
    users.map(async (u) => {
      const resp = await fetch(`http://127.0.0.1:${PROVER_PORT}/prove`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ops: [
            {
              op: "policy",
              policy_id: POLICY_ID,
              data: policyDocBytes(),
              proof: [],
              index: 0,
            },
            u.opJson,
          ],
          steel: {
            chainId: 31337,
            spec: "prague",
            store: storeAddr,
            cells: [u.steelCell],
            sigs: [u.steelSig],
          },
        }),
      });
      const body = (await resp.json()) as { journal?: string; txHash?: string; error?: string };
      if (!body.journal) throw new Error(`prover: ${body.error}`);
      return body as { journal: string; txHash: string };
    }),
  );
  // Every waiter in the batch gets the same journal and the same transaction.
  for (const r of results) {
    expect(r.journal).toBe(results[0]!.journal);
    expect(r.txHash).toBe(results[0]!.txHash);
  }
  return results[0]!;
}

/** The dapp page with a virtual authenticator + the extension wallet connected. */
async function connectDapp(): Promise<{ page: Page; cell: string }> {
  const page = await context!.newPage();
  await page.goto(DAPP_URL);
  const cdp = await context!.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  const accounts = (await dappRequest(page, "eth_requestAccounts", [], "Connect")) as string[];
  expect(accounts.length).toBe(1);
  return { page, cell: accounts[0]! };
}

interface FlowResult {
  cells: string[];
  requestIds: string[];
  users: PreparedUser[];
}

async function fundingFlow(opts: { users: number; nonceBase: bigint; dispute?: boolean }): Promise<FlowResult> {
  const { page, cell } = await connectDapp();
  const users: PreparedUser[] = [];
  users.push(await prepareUser(page, { nonce: opts.nonceBase, cell, pubkeyHex: cellPubkeyHex, dispute: opts.dispute }));
  for (let i = 1; i < opts.users; i++) {
    users.push(await prepareUser(page, { nonce: opts.nonceBase + BigInt(i) }));
  }
  await page.close();
  return { cells: users.map((u) => u.cell), requestIds: users.map((u) => u.requestId), users };
}

test("context funding: advance → ceremony → in-guest proof → ERC20 refund+reward", async () => {
  // The prove request is batched and applied server-side (the txHash comes back with
  // the journal; the ALB1 header + Steel suffix ride inside).
  const { cells, requestIds, users } = await fundingFlow({ users: 1, nonceBase: 1n });
  const { txHash } = await runBatch(users);
  expect(txHash).toMatch(/^0x[0-9a-f]{64}$/);

  // Settlement: refund+reward paid in the coin from the Store's holdings.
  // 1500 refund+reward minus the 10-unit OOV3 settle fee (bond >> 5) the VerifyStmt
  // pulls from the cell.
  const cellCoins = await ethCall(coinAddr, COIN_IFACE.encodeFunctionData("balanceOf", [cells[0]]));
  expect(BigInt(cellCoins)).toBe(1500n - BOND / 32n);
  const ob = await ethCall(coreAddr(), CORE_IFACE.encodeFunctionData("obligationOf", [requestIds[0]]));
  expect(BigInt("0x" + ob.slice(-2))).toBe(1n); // status Settled
});

test("batched proof: two users, one VM execution, one transaction", async () => {
  // Two users' requests merge into ONE batch → one guest execution → one tx.
  const { cells, requestIds, users } = await fundingFlow({ users: 2, nonceBase: 10n });
  const { txHash } = await runBatch(users);
  expect(txHash).toMatch(/^0x[0-9a-f]{64}$/);

  for (let i = 0; i < 2; i++) {
    // Cumulative: earlier tests' payouts sit on user 1's cell.
    const coins = BigInt(await ethCall(coinAddr, COIN_IFACE.encodeFunctionData("balanceOf", [cells[i]])));
    expect(coins).toBeGreaterThanOrEqual(1500n - BOND / 32n);
    const ob = await ethCall(coreAddr(), CORE_IFACE.encodeFunctionData("obligationOf", [requestIds[i]]));
    expect(BigInt("0x" + ob.slice(-2))).toBe(1n); // Settled
  }
});

test("dispute-false: the guarded submit refuses; the obligation sweeps", async () => {
  // The server preflights the apply; a resolved-false statement fails the preflight —
  // no transaction is sent, the obligation survives, and the expiry sweep recovers
  // the advance. (Balance is cumulative: earlier tests' payouts sit on the cell.)
  const { cells, requestIds, users } = await fundingFlow({ users: 1, nonceBase: 20n, dispute: true });
  await expect(runBatch(users)).rejects.toThrow(/prover:/);
  const coins = BigInt(await ethCall(coinAddr, COIN_IFACE.encodeFunctionData("balanceOf", [cells[0]])));
  // No payout landed (the balance equals the earlier tests' cumulative payout).
  expect(coins).toBe(2n * (1500n - BOND / 32n));

  // Expiry sweep recovers the advance.
  const before = BigInt((await anvilRpc("eth_getBalance", [storeAddr, "latest"])) as string);
  await anvilRpc("evm_increaseTime", [601]);
  await anvilRpc("evm_mine", []);
  await callFrom(FUNDER, storeAddr, STORE_IFACE.encodeFunctionData("sweepExpired", [requestIds[0]]));
  const after = BigInt((await anvilRpc("eth_getBalance", [storeAddr, "latest"])) as string);
  expect(after).toBe(before + 2_000_000_000_000_000n);
  const ob = await ethCall(coreAddr(), CORE_IFACE.encodeFunctionData("obligationOf", [requestIds[0]]));
  expect(BigInt("0x" + ob.slice(-2))).toBe(2n); // status Swept
});
