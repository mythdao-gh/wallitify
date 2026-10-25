import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { crx } from "@crxjs/vite-plugin";
import manifest from "./manifest.config.js";

// m3-svelte's styles.css exports use the `style` condition which Vite does
// not match on bare specifiers; alias to the real files instead.
const m3etc = (name: string): string =>
  fileURLToPath(
    new URL(`./node_modules/m3-svelte/package/etc/${name}`, import.meta.url),
  );

export default defineConfig({
  plugins: [svelte(), crx({ manifest })],
  resolve: {
    alias: {
      "m3-svelte-styles": m3etc("styles.css"),
      "m3-svelte-recommended-styles": m3etc("recommended-styles.css"),
    },
  },
  build: {
    // MV3 service workers support native dynamic import; vite's modulepreload
    // polyfill touches document (no document in a SW) and breaks them.
    modulePreload: false,
    // MV3 service worker + content scripts must not be split.
    rollupOptions: {
      // The approval window is opened programmatically (chrome.windows.create),
      // not via the manifest, so it must be an explicit build input.
      input: {
        approval: fileURLToPath(
          new URL("./src/ui/approval/approval.html", import.meta.url),
        ),
      },
      output: {
        // Stable name for the lazily-imported wallet chunk: the service worker
        // imports it via chrome.runtime.getURL with @vite-ignore (vite's
        // __vitePreload wrapper touches window/document — absent in a SW).
        entryFileNames: (chunkInfo: { name?: string }) =>
          chunkInfo.name === "autoliftWallet"
            ? "assets/autolift-wallet.js"
            : "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    hmr: { port: 5173 },
  },
});
