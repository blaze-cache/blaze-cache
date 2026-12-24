// Bundle-size budgets for every shipped package — the pre-beta.2 gate from the 0.6.0
// roadmap ("size-limit budgets for every shipped package, measured against the beta.1
// baseline").
//
// How to read a section:
//
// * `path` is the package's built entry point (`dist/`), so the measurement is what an
//   app actually imports, not the TypeScript sources.
// * `gzip: true` budgets the gzip cost (the number a CDN serves); size-limit's default
//   is brotli.
// * `ignore` externalizes workspace siblings and runtime peers, so each section measures
//   **that package's own code** — a change in `@blaze-cache/core` is caught by core's
//   budget, not re-charged to every binding that imports it.
//
// Every `limit` is the measured 0.6.0-beta.1-line baseline × 1.15, rounded up to 0.1 kB
// (50 B under 1 kB): headroom for incidental churn, tight enough that a real growth
// shows up. A deliberate size increase must raise the budget in the same PR, which makes
// every growth reviewable. The frozen 0.5.0 packages measure their 0.5.0 dists (byte
// identical to beta.1); `@blaze-cache/next` is new in beta.2, so its baseline is its
// first shipped size.

/** @type {import('size-limit').SizeLimitConfig} */
export default [
  {
    name: '@blaze-cache/core',
    path: 'packages/core/dist/index.js',
    gzip: true,
    limit: '24.9 kB',
  },
  {
    name: '@blaze-cache/core/shared',
    path: 'packages/core/dist/shared.js',
    gzip: true,
    limit: '600 B',
  },
  {
    name: '@blaze-cache/core/wasm',
    path: 'packages/core/dist/wasm.js',
    gzip: true,
    limit: '7.3 kB',
  },
  {
    name: '@blaze-cache/integration-core',
    path: 'packages/integration-core/dist/index.js',
    gzip: true,
    ignore: ['@blaze-cache/core'],
    limit: '5.1 kB',
  },
  {
    name: '@blaze-cache/integration-core/snapshot',
    path: 'packages/integration-core/dist/snapshot.js',
    gzip: true,
    ignore: ['@blaze-cache/core'],
    limit: '2.6 kB',
  },
  {
    name: '@blaze-cache/integration-core/testing',
    path: 'packages/integration-core/dist/testing.js',
    gzip: true,
    ignore: ['@blaze-cache/core'],
    limit: '9.8 kB',
  },
  {
    name: '@blaze-cache/react',
    path: 'packages/react/dist/index.js',
    gzip: true,
    ignore: ['react', 'react-dom', '@blaze-cache/core', '@blaze-cache/integration-core'],
    limit: '2.4 kB',
  },
  {
    name: '@blaze-cache/next',
    path: 'packages/next/dist/index.js',
    gzip: true,
    ignore: [
      'next',
      'react',
      'react-dom',
      '@blaze-cache/core',
      '@blaze-cache/fetch',
      '@blaze-cache/integration-core',
      '@blaze-cache/react',
    ],
    limit: '3.2 kB',
  },
  {
    name: '@blaze-cache/next/fetch',
    path: 'packages/next/dist/fetch.js',
    gzip: true,
    ignore: ['@blaze-cache/core', '@blaze-cache/fetch', '@blaze-cache/integration-core'],
    limit: '450 B',
  },
  {
    name: '@blaze-cache/fetch',
    path: 'packages/fetch/dist/index.js',
    gzip: true,
    ignore: ['@blaze-cache/core'],
    limit: '3.5 kB',
  },
  {
    name: '@blaze-cache/axios',
    path: 'packages/axios/dist/index.js',
    gzip: true,
    ignore: ['@blaze-cache/core', 'axios'],
    limit: '3.4 kB',
  },
  {
    name: '@blaze-cache/ky',
    path: 'packages/ky/dist/index.js',
    gzip: true,
    ignore: ['@blaze-cache/core', 'ky'],
    limit: '3 kB',
  },
  {
    name: '@blaze-cache/ofetch',
    path: 'packages/ofetch/dist/index.js',
    gzip: true,
    ignore: ['@blaze-cache/core', 'ofetch', 'ufo'],
    limit: '4.2 kB',
  },
  {
    name: '@blaze-cache/react-query',
    path: 'packages/react-query/dist/index.js',
    gzip: true,
    ignore: ['@blaze-cache/core', '@tanstack/react-query'],
    limit: '2.6 kB',
  },
  {
    name: '@blaze-cache/swr',
    path: 'packages/swr/dist/index.js',
    gzip: true,
    ignore: ['@blaze-cache/core', 'swr'],
    limit: '1.3 kB',
  },
  {
    name: '@blaze-cache/vue',
    path: 'packages/vue/dist/index.js',
    gzip: true,
    ignore: [
      'vue',
      '@blaze-cache/core',
      '@blaze-cache/integration-core',
      '@blaze-cache/integration-core/snapshot',
    ],
    limit: '1.7 kB',
  },
  {
    name: '@blaze-cache/pinia',
    path: 'packages/pinia/dist/index.js',
    gzip: true,
    ignore: [
      'vue',
      'pinia',
      '@blaze-cache/vue',
      '@blaze-cache/integration-core',
      '@blaze-cache/integration-core/snapshot',
    ],
    limit: '1.1 kB',
  },
  {
    name: '@blaze-cache/svelte',
    path: 'packages/svelte/dist/index.js',
    gzip: true,
    ignore: [
      'svelte',
      'svelte/store',
      '@blaze-cache/core',
      '@blaze-cache/integration-core',
      '@blaze-cache/integration-core/snapshot',
    ],
    // Measured 0.6.0-beta.4-line baseline: 1.03 kB gzipped × 1.15 → 1.2 kB.
    limit: '1.2 kB',
  },
  {
    name: '@blaze-cache/svelte/runes',
    path: 'packages/svelte/dist/runes.svelte.js',
    gzip: true,
    ignore: [
      'svelte',
      'svelte/reactivity',
      'svelte/internal/client',
      '@blaze-cache/core',
      '@blaze-cache/integration-core',
      '@blaze-cache/integration-core/snapshot',
    ],
    // Measured 0.6.0-beta.4-line baseline: 429 B gzipped × 1.15 → 500 B.
    limit: '500 B',
  },
  {
    name: '@blaze-cache/sveltekit',
    path: 'packages/sveltekit/dist/index.js',
    gzip: true,
    ignore: [
      'svelte',
      'svelte/store',
      '@blaze-cache/core',
      '@blaze-cache/integration-core',
      '@blaze-cache/integration-core/snapshot',
      '@blaze-cache/svelte',
    ],
    // Measured 0.6.0-beta.4-line baseline: 1.64 kB gzipped × 1.15 → 1.9 kB.
    limit: '1.9 kB',
  },
  {
    name: '@blaze-cache/solid',
    path: 'packages/solid/dist/index.js',
    gzip: true,
    ignore: [
      'solid-js',
      'solid-js/web',
      '@blaze-cache/core',
      '@blaze-cache/integration-core',
      '@blaze-cache/integration-core/snapshot',
    ],
    // Measured 0.6.0-beta.5-line baseline: 1.45 kB gzipped × 1.15 → 1.7 kB.
    limit: '1.7 kB',
  },
  {
    name: '@blaze-cache/devtools',
    path: 'packages/devtools/dist/index.js',
    gzip: true,
    ignore: ['@blaze-cache/core'],
    limit: '6.8 kB',
  },
  {
    name: '@blaze-cache/devtools-react',
    path: 'packages/devtools-react/dist/index.js',
    gzip: true,
    ignore: ['@blaze-cache/core', '@blaze-cache/devtools', 'react', 'react-dom'],
    limit: '10.5 kB',
  },
];
