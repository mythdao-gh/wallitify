import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";

/** Svelte config for the extension UI (no SvelteKit; crxjs + vite). */
export default {
  preprocess: vitePreprocess(),
};
