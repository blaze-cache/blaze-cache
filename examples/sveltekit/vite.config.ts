import adapter from '@sveltejs/adapter-node'
import { sveltekit } from '@sveltejs/kit/vite'
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte'
import { defineConfig } from 'vite'

// SvelteKit 3: `svelte.config.js` no longer exists — the kit config (adapter) and the
// options forwarded to vite-plugin-svelte (preprocess) live in the plugin call.
export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter(),
      preprocess: vitePreprocess(),
    }),
  ],
  // Vite 8 externalises the workspace packages in the SSR build, which would leave the
  // server graph with bare `@blaze-cache/*` imports (the spec allows only
  // integration-core/snapshot + core/shared). Force them into the bundle — the state
  // SvelteKit 2 produced, and what `scripts/check-server-bundle.mjs` asserts.
  ssr: { noExternal: [/^@blaze-cache\//] },
})
