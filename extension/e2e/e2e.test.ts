/**
 * End-to-end: real Chromium with the built extension loaded.
 *
 * Flow covered:
 *  1. In-page stub installs window.wallitify + window.ethereum.
 *  2. A mock wallet (raw window.wallitify API, like the userscript) registers.
 *  3. Dapp calls eth_requestAccounts → approval window opens → approve →
 *     merged accounts returned.
 *  4. personal_sign routes to the wallet; signature comes back.
 *  5. eth_accounts only shows granted accounts; revoking all permissions
 *     emits accountsChanged with an empty list.
 */
import { test, expect, chromium, type BrowserContext, type Page } from "playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(__dirname, "../dist");
const MOCK_WALLET_URL = "https://mock-wallet.example/";
const DAPP_URL = "https://dapp.example/";

const ACCOUNT_A = "0x1111111111111111111111111111111111111111";
const ACCOUNT_B = "0x2222222222222222222222222222222222222222";

test.describe.configure({ mode: "serial" });

test.setTimeout(60_000);

let context: BrowserContext;

test.beforeAll(async () => {
  context = await chromium.launchPersistentContext("", {
    headless: false,
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      "--headless=new",
      "--no-first-run",
    ],
  });

  // Serve the mock wallet page (registers a wallet via the raw API).
  await context.route(MOCK_WALLET_URL, async (route) => {
    await route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><title>mock wallet</title></head>
<body><script>
(function () {
  var ACCOUNTS = ${JSON.stringify([ACCOUNT_A, ACCOUNT_B])};
  function waitForApi(cb, deadline) {
    if (window.wallitify && window.wallitify.apiVersion === 1) return cb(window.wallitify);
    if (Date.now() > deadline) return console.error("[mock] stub never appeared");
    setTimeout(function () { waitForApi(cb, deadline); }, 25);
  }
  waitForApi(function (api) {
    var session = api.register({ name: "Mock Wallet" });
    session.ack.then(function (info) { window.__walletId = info.walletId; });
    session.port.onmessage = function (event) {
      var req = event.data;
      if (!req || typeof req.id !== "string") return;
      if (req.kind === "getAccounts") {
        session.port.postMessage({ id: req.id, result: ACCOUNTS });
      } else if (req.kind === "signMessage") {
        session.port.postMessage({ id: req.id, result: "0xmocksignature" });
      } else {
        session.port.postMessage({ id: req.id, error: { code: 4200, message: "unsupported" } });
      }
    };
    session.port.start();
  }, Date.now() + 5000);
})();
</script></body></html>`,
    });
  });

  // Serve the dapp page.
  await context.route(DAPP_URL, async (route) => {
    await route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><title>dapp</title></head>
<body><script>
window.__results = {};
window.__accountsChangedEvents = [];
function run() {
  if (!window.ethereum) return setTimeout(run, 25);
  window.ethereum.on("accountsChanged", function (accs) {
    window.__accountsChangedEvents.push(accs);
  });
  window.__provider = window.ethereum;
  window.__ready = true;
}
run();
</script></body></html>`,
    });
  });
});

test.afterAll(async () => {
  await context?.close();
});

test("full flow: register → connect (approval) → sign → revoke", async () => {
  // 1. Open the mock wallet page; it registers with the extension.
  const walletPage: Page = await context.newPage();
  await walletPage.goto(MOCK_WALLET_URL);
  await walletPage.waitForFunction(() => (window as never as { __walletId?: string })["__walletId"] !== undefined, undefined, { timeout: 15_000 });
  const walletId = await walletPage.evaluate(() => (window as never as { __walletId: string })["__walletId"]);
  expect(walletId).toBeTruthy();

  // 2. Open the dapp page; the stub injects window.ethereum.
  const dappPage: Page = await context.newPage();
  await dappPage.goto(DAPP_URL);
  await dappPage.waitForFunction(() => (window as never as { __ready?: boolean })["__ready"] === true, undefined, { timeout: 15_000 });

  // 3. eth_requestAccounts → approval window opens.
  const approvalPromise = context.waitForEvent("page", { timeout: 15_000 });
  const requestPromise = dappPage.evaluate(() =>
    (window as never as { __provider: { request(a: { method: string }): Promise<unknown> } })["__provider"].request({
      method: "eth_requestAccounts",
    }),
  );
  const approvalPage = await approvalPromise;
  await approvalPage.waitForLoadState("domcontentloaded");
  // Approve with the default (all accounts selected).
  await approvalPage.getByRole("button", { name: "Connect" }).click({ timeout: 15_000 });

  const accounts = (await requestPromise) as string[];
  expect(accounts.map((a) => a.toLowerCase())).toEqual([ACCOUNT_A, ACCOUNT_B].map((a) => a.toLowerCase()));

  // 4. eth_accounts reflects grants without a new prompt.
  const listed = (await dappPage.evaluate(() =>
    (window as never as { __provider: { request(a: { method: string }): Promise<unknown> } })["__provider"].request({ method: "eth_accounts" }),
  )) as string[];
  expect(listed).toEqual(accounts);

  // 5. personal_sign routes to the wallet — requires a fresh approval.
  const signApprovalPromise = context.waitForEvent("page", { timeout: 15_000 });
  const sigPromise = dappPage.evaluate(
    (account) =>
      (window as never as { __provider: { request(a: { method: string; params: unknown[] }): Promise<unknown> } })["__provider"].request({
        method: "personal_sign",
        params: ["hello", account],
      }),
    ACCOUNT_A,
  );
  const signApprovalPage = await signApprovalPromise;
  await signApprovalPage.waitForLoadState("domcontentloaded");
  await signApprovalPage.getByRole("button", { name: "Approve" }).click({ timeout: 15_000 });
  expect(await sigPromise).toBe("0xmocksignature");

  // 6. eth_chainId answers from config (default chain 1).
  const chainId = await dappPage.evaluate(() =>
    (window as never as { __provider: { request(a: { method: string }): Promise<unknown> } })["__provider"].request({ method: "eth_chainId" }),
  );
  expect(chainId).toBe("0x1");

  // 7. Revoke via the popup's message API (same path the UI uses): simulate
  //    by messaging the background directly from the dapp page context via a
  //    service-worker fetch is not possible; instead use the extension's
  //    options page to revoke all.
  const optionsPage = await context.newPage();
  const extensionId = await (async () => {
    const workers = context.serviceWorkers();
    for (const w of workers) {
      const m = w.url().match(/chrome-extension:\/\/([^/]+)\//);
      if (m) return m[1];
    }
    return null;
  })();
  expect(extensionId).toBeTruthy();
  await optionsPage.goto(`chrome-extension://${extensionId}/src/ui/options/options.html`);
  await optionsPage.waitForLoadState("domcontentloaded");

  const revoked = await optionsPage.evaluate(async (dappOrigin) => {
    const res = await chrome.runtime.sendMessage({ kind: "revokeAll", dappOrigin });
    return (res as { ok: boolean }).ok;
  }, "https://dapp.example");
  expect(revoked).toBe(true);

  // 8. eth_accounts now returns empty; an accountsChanged event fired.
  await dappPage.waitForFunction(
    () => (window as never as { __accountsChangedEvents: unknown[] })["__accountsChangedEvents"].length > 0,
    undefined,
    { timeout: 15_000 },
  );
  const after = (await dappPage.evaluate(() =>
    (window as never as { __provider: { request(a: { method: string }): Promise<unknown> } })["__provider"].request({ method: "eth_accounts" }),
  )) as string[];
  expect(after).toEqual([]);
});
