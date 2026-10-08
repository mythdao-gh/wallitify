import { defineConfig } from "playwright/test";

/**
 * Extension e2e: runs against the built extension in dist/. The test itself
 * launches a persistent Chromium context with the extension loaded, so no
 * Playwright "projects" are used.
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 90_000,
  retries: 0,
  workers: 1,
  reporter: "list",
});
