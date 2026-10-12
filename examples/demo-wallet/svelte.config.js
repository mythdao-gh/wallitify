import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";

/** Svelte config for the demo wallet (plain vite, no SvelteKit). */
export default {
  preprocess: vitePreprocess(),
};
