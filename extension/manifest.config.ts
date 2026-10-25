import type { ManifestV3Export } from "@crxjs/vite-plugin";

/**
 * MV3 manifest. Chrome target primary; Firefox works via the same bridge
 * (no MAIN-world content script required — stub is injected via a script
 * tag, see src/content/index.ts).
 */
const manifest: ManifestV3Export = {
  manifest_version: 3,
  name: "Wallitify",
  version: "0.1.0",
  description:
    "One merged wallet per page: web wallets register themselves, Wallitify injects a single aggregated EIP-1193 provider.",
  permissions: ["storage", "tabs"],
  host_permissions: ["<all_urls>"],
  background: {
    service_worker: "src/background/index.ts",
    type: "module",
  },
  content_scripts: [
    {
      matches: ["http://*/*", "https://*/*"],
      js: ["src/content/index.iife.ts"],
      run_at: "document_start",
      all_frames: true,
    },
  ],
  action: {
    default_popup: "src/ui/popup/popup.html",
    default_title: "Wallitify",
  },
  options_page: "src/ui/options/options.html",
  web_accessible_resources: [
    {
      resources: ["stub.js"],
      matches: ["http://*/*", "https://*/*"],
    },
  ],
};

export default manifest;
