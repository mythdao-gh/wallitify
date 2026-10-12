import { describe, expect, it } from "vitest";
import { handleUiMessage } from "./ui-messages.js";
import { memoryConfigStorage } from "./config.js";
import { memoryPermissionStore } from "./permissions.js";
import { createRegistry } from "./registry.js";
import { createApprovalManager } from "./approvals.js";

function deps() {
  return {
    config: memoryConfigStorage(),
    permissions: memoryPermissionStore(),
    registry: createRegistry(),
    approvals: createApprovalManager(() => {}),
  };
}

describe("ui-messages bundlers config", () => {
  it("round-trips a bundler entry via setConfig/getConfig", async () => {
    const d = deps();
    const res = await handleUiMessage(d, {
      kind: "setConfig",
      patch: {
        bundlers: {
          "1": {
            url: "https://bundler.example",
            paymasterUrl: "https://pm.example",
          },
        },
      },
    });
    expect(res.ok).toBe(true);
    const got = await handleUiMessage(d, { kind: "getConfig" });
    expect(got.ok && got.config?.bundlers["1"]).toEqual({
      url: "https://bundler.example",
      paymasterUrl: "https://pm.example",
    });
  });

  it("round-trips an entry without a paymaster", async () => {
    const d = deps();
    await handleUiMessage(d, {
      kind: "setConfig",
      patch: {
        bundlers: { "137": { url: "https://polygon-bundler.example" } },
      },
    });
    const got = await handleUiMessage(d, { kind: "getConfig" });
    expect(got.ok && got.config?.bundlers["137"]).toEqual({
      url: "https://polygon-bundler.example",
    });
  });

  it("rejects invalid chain ids and non-http urls (silently drops, keeps ok)", async () => {
    const d = deps();
    await handleUiMessage(d, {
      kind: "setConfig",
      patch: { bundlers: { abc: { url: "ftp://x" } } },
    });
    const got = await handleUiMessage(d, { kind: "getConfig" });
    // invalid patch drops the bundlers key entirely; previous value kept
    expect(got.ok && got.config?.bundlers).toEqual({});
  });

  it("merges with existing bundlers on repeated setConfig", async () => {
    const d = deps();
    const cfg = await d.config.set({
      bundlers: { "1": { url: "https://a.example" } },
    });
    expect(cfg.bundlers["1"]).toBeTruthy();
    await handleUiMessage(d, {
      kind: "setConfig",
      patch: {
        bundlers: {
          "1": { url: "https://a.example" },
          "10": { url: "https://b.example" },
        },
      },
    });
    const got = await handleUiMessage(d, { kind: "getConfig" });
    expect(got.ok && Object.keys(got.config?.bundlers ?? {})).toEqual([
      "1",
      "10",
    ]);
  });
});
