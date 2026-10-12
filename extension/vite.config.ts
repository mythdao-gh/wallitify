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
        manualChunks: undefined,
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    hmr: { port: 5173 },
  },
});
