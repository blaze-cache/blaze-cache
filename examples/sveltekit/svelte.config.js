import adapter from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

/** @type {import('@sveltejs/kit').Config} */
const config = {
  preprocess: vitePreprocess(),
  kit: {
    // adapter-node: the e2e parity suite runs the production `node build` output, the
    // same artifact a deployment would ship.
    adapter: adapter(),
  },
};

export default config;
