import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vite';

/**
 * The cross-framework harness page (0.6.0 Stage 6 browser gate: "cross-framework records
 * sharing one cache"). React and Vue mount over the *same* `@blaze-cache/core` instance,
 * so the spec can prove a write from one framework reaches the other live, both frames'
 * records coexist in one store, and unmounting both leaves the shared multiplexer with
 * zero listeners.
 *
 * Built and previewed through `vite preview --host 127.0.0.1 --port 4190` from the
 * playwright config — the same production-bundle path every example suite takes. Plain
 * `createElement` / `h()` on purpose: no JSX transform, no SFC compiler, one less moving
 * part in a harness whose only job is to exercise the bindings.
 */
export default defineConfig({
  // Explicit: `--config` keeps vite's root at the *cwd* (tests/examples), not here —
  // without it the `index.html` entry resolves to the wrong directory.
  root: fileURLToPath(new URL('.', import.meta.url)),
  server: {
    host: '127.0.0.1',
    port: 4190,
    strictPort: true,
    // Workspace links resolve to their real paths under the repo root; open it so a
    // local `vite` dev run can serve them.
    fs: { allow: ['../../..'] },
  },
  preview: {
    host: '127.0.0.1',
    port: 4190,
    strictPort: true,
  },
  optimizeDeps: {
    // `@blaze-cache/core` resolves its wasm through `new URL('../pkg/…', import.meta.url)`
    // (or an explicit `?url` import); pre-bundling would break either. Same rule as the
    // devtools harness and the examples.
    exclude: ['@blaze-cache/core'],
  },
  resolve: { dedupe: ['react', 'react-dom', 'vue'] },
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
  },
});
