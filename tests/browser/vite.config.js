import { defineConfig } from 'vite';

/**
 * The devtools test harness page — same shape as `benchmarks/browser`: `@blaze-cache/core`
 * resolves its wasm through `new URL('../pkg/…', import.meta.url)`, so it stays out of
 * dependency pre-bundling and `fs.allow` opens the repo root to the workspace imports.
 * React is pre-bundled and deduped so the page and `@blaze-cache/devtools-react` share one
 * instance — the same single-React guarantee the bench's `--devtools` mount needs.
 *
 * Ports are fixed because Playwright's two webServers address them directly: 5173 serves
 * the dev harness (`PROD` false → the automatic gate is on), 4173 previews the `vite build`
 * output the production-gate suite asserts against (`PROD` true — a real bundle, not a
 * flag). `strictPort` keeps a stray server from silently absorbing a suite run.
 */
export default defineConfig({
  base: './',
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    fs: { allow: ['..', '../..'] },
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
  },
  optimizeDeps: {
    exclude: ['@blaze-cache/core'],
    include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
  },
  resolve: { dedupe: ['react', 'react-dom'] },
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
  },
});
