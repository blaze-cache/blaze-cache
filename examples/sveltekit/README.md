# `@blaze-cache/sveltekit` example — hooks, load snapshot and SSR parity

The Stage 4 example from the 0.6.0 roadmap: a cache initialised only in the browser by
`hooks.client.ts`, a per-request snapshot bridged through SvelteKit's own `load`, and a
root layout that hands it to every component through context — with the first client pass
painting exactly what the server painted.

## What it demonstrates

| Piece                                                                                                              | Where                                     |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| Browser-only cache init: `await createBlazeKitCache(...)` at module scope, gated on `$app/environment`'s `browser` | `src/hooks.client.ts`, `src/lib/blaze.ts` |
| Server→client bridge: `makeSnapshotFromRecords(records)` → `data.blaze` in the root load                           | `src/routes/+layout.server.ts`            |
| Context hand-off: `setBlazeKitContext({ browser, cache, snapshot })`, then `$effect.pre` restore on later loads    | `src/routes/+layout.svelte`               |
| Compat stores reading through the context — one component, SSR facade in the render, real cache in the browser     | `src/routes/+page.svelte`                 |
| Identical server HTML and first client pass — no hydration warnings                                                | `e2e/ssr-parity.spec.ts`                  |
| No wasm, no IndexedDB on the server: the build fails if the server graph carries either, or an unsafe import       | `scripts/check-server-bundle.mjs`         |

The whole app shares one module: `src/lib/blaze.ts` top-level-awaits the cache, so every
importer waits for it and hydration cannot race it. On the server `browser` is `false`,
the ternary never calls `createBlazeKitCache`, and the dynamic `import('@blaze-cache/core')`
inside the package stays an unexecuted line — which is what the bundle check proves
against the built output rather than the sources.

Persistence is deliberately `false`: the only data the client holds is what the server
bridged, so parity is exact. Swap it for `{ namespace: 'blaze-sveltekit' }` to
write-through to IndexedDB — the restore is insert-if-absent, so the bridged records
still win over a stale hydrated copy.

## Running it

```bash
# from the repository root: build the wasm, the packages, then the example
pnpm build
pnpm dev:sveltekit                                     # development
pnpm --filter blaze-cache-example-sveltekit build      # production build + the server-bundle check
pnpm --filter blaze-cache-example-sveltekit start      # node build (adapter-node)
```

## The parity suite

```bash
pnpm --filter blaze-cache-example-sveltekit build     # vite build + check-server-bundle
pnpm --filter blaze-cache-example-sveltekit test:e2e  # Playwright against `node build`
```

Two tests, Chromium, against the **production** adapter-node output (not the dev server):

1. **Parity** — fetches the raw server HTML, then loads the page with a recorder
   installed before any page script: the hydration gate must start `false` in the server
   markup and flip exactly once to `true`, the seeded list must never change between the
   server paint and the hydrated pass, and Svelte must log no hydration warnings.
2. **Seeding** — the layout's snapshot records are staged beside the live cache (read via
   `readRestored`, since restores are not writes), the stores painted the same records on
   the first pass, and `cache.has` stays `false`: reading never writes.

The context contract itself — browser-gated install, named-throw when `browser: true`
arrives without a cache, per-request server facade — is pinned by the package's suite in
`packages/sveltekit/test`; this suite proves the same contract end-to-end through a real
SvelteKit server render.
