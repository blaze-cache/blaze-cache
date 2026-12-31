<p align="center">
  <img src="https://raw.githubusercontent.com/blaze-cache/blaze-cache/main/docs/assets/blaze-cache-logo.png" alt="Blaze Cache logo" width="150">
</p>

<h1 align="center">@blaze-cache/sveltekit</h1>

SvelteKit SSR wiring for Blaze Cache — browser-only cache creation in `hooks.client.ts`, a
per-request server cache over your `load` snapshot, and the one-call context hand-off for
`+layout.svelte`. The snapshot travels through SvelteKit's own data mechanism, so the
server renders from exactly the records the first client pass hydrates from.

## What this is (and is not)

| Package                                                                                        | Role                                                                                              |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **`@blaze-cache/sveltekit`**                                                                   | this package: the SvelteKit split — init in `hooks.client.ts`, hand-off in the layout, SSR facade |
| [`@blaze-cache/svelte`](https://www.npmjs.com/package/@blaze-cache/svelte)                     | the reactivity itself: context, `blazeStore`, `blazeQueryStore`, the runes path                   |
| [`@blaze-cache/core`](https://www.npmjs.com/package/@blaze-cache/core)                         | the cache (wasm-backed; created only in the browser)                                              |
| [`@blaze-cache/integration-core`](https://www.npmjs.com/package/@blaze-cache/integration-core) | the shared bridge: `makeSnapshotFromRecords` / `restoreSnapshot` under `/snapshot`                |

This package never serialises, transports or redacts anything itself: the server's `load`
builds the snapshot, SvelteKit's `data` carries it, and this package stages it beside the
client cache (or wraps it in the server facade) on the other side.

Like every binding in the 0.6.0 line, it wraps **the cache itself**, not a query library.
If you already run TanStack Query or SWR, their adapters —
[`@blaze-cache/react-query`](https://www.npmjs.com/package/@blaze-cache/react-query) and
[`@blaze-cache/swr`](https://www.npmjs.com/package/@blaze-cache/swr) — mirror _those
libraries'_ query caches through Blaze and are the better fit.

## Install

```sh
npm install @blaze-cache/sveltekit   # svelte ^5, @blaze-cache/svelte and @blaze-cache/integration-core are peer dependencies
```

`@beta` is npm's dist-tag for prereleases; append it to install a prerelease instead of
this stable release.

- **ESM only**, `sideEffects: false`.
- No wasm, no IndexedDB, no DOM at module scope: importing this package during SSR loads
  no wasm and touches no IndexedDB. The single `import('@blaze-cache/core')` is dynamic
  and browser-gated.
- No `@sveltejs/kit` dependency: the package never imports `$app/*` for the app — you pass
  `browser` in, which is why it works across kit versions.

## Quick start

```ts
// src/lib/blaze.ts (or #lib/blaze) — the app's one cache, created in the browser only
import { browser } from '$app/env'; // SvelteKit 2: $app/environment
import { createBlazeKitCache } from '@blaze-cache/sveltekit';

// Top-level await: every importer waits for it, so the cache exists before the first
// component initialises. On the server the ternary never calls the package.
export const cache = browser
  ? await createBlazeKitCache({ browser, persistence: { namespace: 'my-app' } })
  : undefined;
```

```ts
// src/hooks.client.ts — pull the module into the client bootstrap
import '#lib/blaze'; // SvelteKit 2: $lib/blaze
```

```ts
// src/routes/+layout.server.ts — the load half: this request's records, per request
import { makeSnapshotFromRecords } from '@blaze-cache/integration-core/snapshot';

export const load = async () => ({
  blaze: makeSnapshotFromRecords([
    { key: 'user:me', value: await getUser(), tags: ['framework', 'user'] },
  ]),
});
```

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
  import { browser } from '$app/env';
  import { setBlazeKitContext } from '@blaze-cache/sveltekit';

  import { cache } from '#lib/blaze';
  import type { LayoutData } from './$types';

  let { data, children }: { data: LayoutData; children: import('svelte').Snippet } = $props();

  const blaze = setBlazeKitContext({ browser, cache, snapshot: data.blaze });

  // The layout outlives client-side navigations: restore on every load flush
  // (insert-if-absent and idempotent, so firing on the first one is free).
  $effect.pre(() => {
    blaze.restore(data.blaze);
  });
</script>

{@render children()}
```

Any component beneath the layout reads through the installed context with
`@blaze-cache/svelte`'s `blazeStore` / `blazeQueryStore` (or `blazeValue` from `/runes`) —
see that package's [README](https://www.npmjs.com/package/@blaze-cache/svelte).

## Exports

| Export                                             | What it gives you                                                     |
| -------------------------------------------------- | --------------------------------------------------------------------- |
| `createBlazeKitCache(options)`                     | the browser cache, or `undefined` on the server                       |
| `setBlazeKitContext({ browser, cache, snapshot })` | installs the context; returns `{ cache, restore(snapshot) }`          |
| `BlazeKitServerCache`                              | the per-request `BlazeCache`-shaped facade over a snapshot (advanced) |

### `createBlazeKitCache` — one dynamic import, browser only

```ts
const cache = await createBlazeKitCache({ browser, ...coreOptions });
```

Takes core's `BlazeCacheOptions` plus `browser` (from `$app/env`). When `browser` is
`false` it resolves to `undefined` **before** the `import('@blaze-cache/core')` line, so
the wasm-backed root is never reached on the server. Call it once at module scope from
`hooks.client.ts` (or a module it imports) with top-level await: the cache then exists
before SvelteKit starts the client, with no async window for hydration to race.

### `setBlazeKitContext` — one call, both environments

```ts
const blaze = setBlazeKitContext({ browser, cache, snapshot: data.blaze });
```

- **Browser:** stages the snapshot beside the real cache with insert-if-absent semantics
  (a hydration-time IndexedDB value or an app write is never clobbered), then installs the
  cache into Svelte's context. The first client pass reads the exact values the server
  painted.
- **Server:** builds a fresh `BlazeKitServerCache` over the same snapshot and installs
  that instead. One per request, no module singleton, so concurrent renders cannot see
  each other's records.

The returned `restore(snapshot)` stages another snapshot later — wire it to a reactive
statement for client-side navigations. It is idempotent, so calling it with the unchanged
snapshot on every flush costs nothing.

Throws at initialisation (naming the fix) when `browser: true` arrives without a `cache`,
rather than failing at first read.

### `BlazeKitServerCache` — the SSR facade

A synchronous, in-memory `BlazeCache`-shaped view of one request's records: `has`,
`peek`, `keys`, `keysWithTag`, `tagsOf`, `query` / `queryAsync`, and local-only
`set` / `delete` / `clear` / `invalidateTags`. Exported for tests and advanced wiring;
`setBlazeKitContext` creates it for you.

Its query path mirrors core exactly — ascending key order, last-key cursors, exact tag
matching, `ttlRange`, `where` under `fullScan`, the `includeValues` caps — and the
filters core _rejects_ are rejected with the same setup errors, so a misconfigured filter
fails identically on both sides of the boundary. Writes stay local to the render: there is
no storage and no other tab, so nothing is persisted or broadcast.

## SSR boundaries

- **The server only ever sees this request's records.** No wasm, no IndexedDB: the server
  half of the cache is a facade over the snapshot, and its query semantics match the
  client's real cache so a page the server paginated matches what the client answers.
- **The client reconciles on the first pass.** The restored snapshot overlay is read
  through by the stores while the live cache has no row yet; the IndexedDB hydrate (if
  persistence is on) lands insert-if-absent underneath it.
- **Nothing is created at import time.** Importing this package on the server evaluates
  the modules but never executes the dynamic core import.

The `examples/sveltekit` app in the repository proves it against built output:
`scripts/check-server-bundle.mjs` walks the server graph and fails the build on
`blaze_cache_wasm`, any `indexedDB`, or a static import outside `integration-core/snapshot`
and `core/shared`, and a Playwright suite asserts SSR/first-client parity with no
hydration warnings.

## Failure modes

- `setBlazeKitContext({ browser: true })` without a cache throws immediately, naming
  `createBlazeKitCache` in `hooks.client.ts`.
- A malformed or version-unsupported snapshot degrades to an empty cache (the shared
  bridge's contract) — never a throw during render.
- Query setup errors are core's own, thrown from the facade during SSR and from the real
  cache on the client.

## Testing

```sh
pnpm --filter @blaze-cache/sveltekit test
```

Two suites: the SSR render suite under plain `node --test`, and the browser suite under
`--conditions=browser` in `happy-dom` (27 tests: 2 SSR + 25 browser) — the browser gate
(`undefined` on the server, cache on the client), the context contract (browser install,
named throw, restore for navigations), the facade's reads/query/writes against core's
semantics, package shape, and import-time safety of the shipped modules. Type contracts
run under both `bundler` and `node16` resolution.

## Documentation

Setup and the full integration reference live in the
[repository README](https://github.com/blaze-cache/blaze-cache#readme).

## Part of Blaze Cache

- [`@blaze-cache/core`](https://www.npmjs.com/package/@blaze-cache/core) — the cache itself
- [`@blaze-cache/integration-core`](https://www.npmjs.com/package/@blaze-cache/integration-core) — the runtime this package is built on
- [`@blaze-cache/svelte`](https://www.npmjs.com/package/@blaze-cache/svelte) — Svelte bindings (context, stores, runes)
- [`@blaze-cache/vue`](https://www.npmjs.com/package/@blaze-cache/vue) — Vue bindings
- [`@blaze-cache/react`](https://www.npmjs.com/package/@blaze-cache/react) — React bindings
- [`@blaze-cache/pinia`](https://www.npmjs.com/package/@blaze-cache/pinia) — Pinia store persistence
- [`@blaze-cache/axios`](https://www.npmjs.com/package/@blaze-cache/axios) — HTTP adapter
- [`@blaze-cache/fetch`](https://www.npmjs.com/package/@blaze-cache/fetch) — drop-in `fetch()` replacement

## License

[MIT](https://github.com/blaze-cache/blaze-cache/blob/main/LICENSE) © Blaze Cache
