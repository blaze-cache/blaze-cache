<p align="center">
  <img src="https://raw.githubusercontent.com/blaze-cache/blaze-cache/main/docs/assets/blaze-cache-logo.png" alt="Blaze Cache logo" width="150">
</p>

<h1 align="center">@blaze-cache/next</h1>

Next.js (App Router) bindings for Blaze Cache: a provider that bridges a server render's
records into the client cache, a hydration gate that flips only when hydration is really
done, and a `fetch` that stamps Next's tag hierarchy.

There is no cache on the server. A server component or route handler passes plain records
through `makeSnapshotFromRecords()` from `@blaze-cache/integration-core/snapshot`, and the
client provider restores them before first paint.

Like every binding in the 0.6.0 line, this wraps **the cache itself**, not a query
library: `cache.set` is the write and the hooks are the read. If you already run TanStack
Query or SWR, their adapters — [`@blaze-cache/react-query`](https://www.npmjs.com/package/@blaze-cache/react-query)
and [`@blaze-cache/swr`](https://www.npmjs.com/package/@blaze-cache/swr) — mirror _those
libraries'_ query caches through Blaze and are the better fit; this package is for apps
where the cache is the data layer.

## Entry points

| Import                    | What you get                                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `@blaze-cache/next`       | `<BlazeCacheProvider>`, `useBlazeHydrated()`, and the whole `@blaze-cache/react` surface re-exported        |
| `@blaze-cache/next/fetch` | `withBlazeFetch(cache, { route })` — `@blaze-cache/fetch` with the `next:route` hierarchy stamped on writes |

The split is deliberate: the root entry never reaches `@blaze-cache/core` at module scope,
so a server render cannot load wasm. `./fetch` is the one wasm-reaching entry (key hashing
lives in core's root), which is why it is imported from client code only.

## Install

```sh
npm install @blaze-cache/next @blaze-cache/react @blaze-cache/integration-core
# next (^14.2 || ^15), react (^18.2 || ^19) and @blaze-cache/core are peer dependencies
```

`@beta` is npm's dist-tag for prereleases; append it to install a prerelease instead of
this stable release.

- **ESM only**, `sideEffects: false`.
- `'use client'` on every root module: the cache is created in an effect, on the client.

## Quick start

```tsx
// app/todos/page.tsx — a server component: no cache, just records.
import { makeSnapshotFromRecords } from '@blaze-cache/integration-core/snapshot';

import { TodosShell } from './todos-shell.js';

export const dynamic = 'force-dynamic';

export default async function Page() {
  const rows = await loadTodos();
  const snapshot = makeSnapshotFromRecords(
    [{ key: 'next:todos', value: rows, tags: ['framework', 'next'] }],
    { capturedAt: Date.now() },
  );
  return <TodosShell snapshot={snapshot} />;
}
```

```tsx
// app/todos/todos-shell.tsx
'use client';

import { BlazeCacheProvider, useBlazeHydrated, useBlazeValue } from '@blaze-cache/next';

export function TodosShell({ snapshot }: { snapshot: unknown }) {
  return (
    <BlazeCacheProvider
      initialSnapshot={snapshot}
      createCache={{ capacity: 64, persistence: { namespace: 'my-app' } }}
    >
      <Todos />
    </BlazeCacheProvider>
  );
}

function Todos() {
  const hydrated = useBlazeHydrated(); // false on the server and the first client pass
  const todos = useBlazeValue('next:todos'); // reads the server's records before the swap
  return <List hydrated={hydrated} todos={todos ?? []} />;
}
```

## The provider

`<BlazeCacheProvider>` renders its subtree over a **snapshot window** until the real cache
exists:

- **Reads** answer cache-first, restored-record second.
- **Writes** (`set`, `delete`, `invalidateTags`, `clear`, …) are queued, not dropped.
- On mount, an effect creates the cache (or adopts the `cache` prop), restores the
  snapshot into its overlay, replays the queued writes in call order, and settles
  `flush()`. StrictMode's double mount replays exactly once.

Props: `initialSnapshot?`, `createCache?` (options or a factory), `cache?` (wins over
`createCache`), `onError?`, `children?`.

## `useBlazeHydrated()`

`() => boolean` — `false` on the server and on the first client pass, `true` only after
both the snapshot restore and the IndexedDB hydrate have been applied and reconciled
(newer disk data wins, and queued pre-swap writes are replayed). Render the same markup
either way and flip content on it: that is what keeps hydration warning-free. Throws
outside a provider.

## `withBlazeFetch`

```ts
import { withBlazeFetch } from '@blaze-cache/next/fetch';

const request = withBlazeFetch(cache, { route: 'todos' });
await request('/api/todos');
// stored tags: framework → next → next:route → next:route:todos → fetch → get /api/todos
cache.invalidateTags('next:route'); // client-side revalidateTag
```

Everything `@blaze-cache/fetch` does (freshness, `Cache-Control`, coalescing, `vary`) is
inherited unchanged; only tag resolution differs. A caller's own `tags` are **appended
to** the hierarchy, never substituted for it, so a per-request tag list cannot
un-stamp `next:route`. `route` must not contain `:` (a segment separator would make the
hierarchy ambiguous).

Next's patched `fetch` adds its router headers to every response's `Vary`; the wrapper
only stores a variant it can key on, so pass them through `varyHeaders` (see the
Next example in the repo).

## Testing

```sh
pnpm --filter @blaze-cache/next test
```

The suite runs against the built `dist/` in `happy-dom` under `node:test`: the shared
conformance suite (ten cases, no skips), the snapshot window's read/write/replay rules,
provider hydration and StrictMode, fetch tag composition, server-safety checks on the
emitted modules, and `expect-type` cases for both entry points under
`moduleResolution: bundler` and `node16`.

## Documentation

Setup and the full integration reference live in the
[repository README](https://github.com/blaze-cache/blaze-cache#readme).

## Part of Blaze Cache

- [`@blaze-cache/core`](https://www.npmjs.com/package/@blaze-cache/core) — the cache itself
- [`@blaze-cache/integration-core`](https://www.npmjs.com/package/@blaze-cache/integration-core) — the runtime this package is built on
- [`@blaze-cache/react`](https://www.npmjs.com/package/@blaze-cache/react) — the React binding this package re-exports
- [`@blaze-cache/fetch`](https://www.npmjs.com/package/@blaze-cache/fetch) — the fetch wrapper `./fetch` extends

## License

[MIT](https://github.com/blaze-cache/blaze-cache/blob/main/LICENSE) © Blaze Cache
