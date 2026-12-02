import { defineConfig } from 'vite';

/**
 * The benchmark page imports the shared harness from `../cache/`, and `@blaze-cache/core`
 * resolves its wasm asset through `new URL('../pkg/…', import.meta.url)`. Excluding core from
 * dependency pre-bundling keeps that URL intact so Vite emits the binary as an asset instead
 * of trying to inline it into a pre-bundle. `server.fs.allow` opens the repo root to the
 * `../cache/` imports; `build` uses a relative base so the output can be hosted anywhere.
 * The `--devtools` mount imports React on a page that otherwise has none: pre-bundling it
 * stops Vite from discovering a "new" dependency mid-run and reloading the page out from
 * under the panel, and `dedupe` guarantees the workspace packages and the page share one
 * React instance.
 */
export default defineConfig({
  base: './',
  server: {
    host: '127.0.0.1',
    fs: { allow: ['..', '../..'] },
    port: 0,
    strictPort: false,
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
