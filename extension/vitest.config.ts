import { defineConfig } from "vitest/config";

/** Unit tests only; Playwright e2e lives in e2e/ and runs via test:e2e. */
export default defineConfig({
  test: {
    exclude: ["e2e/**", "node_modules/**", "dist/**"],
  },
});
