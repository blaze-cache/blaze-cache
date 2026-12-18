<p align="center">
  <img src="https://raw.githubusercontent.com/blaze-cache/blaze-cache/main/docs/assets/blaze-cache-logo.png" alt="Blaze Cache logo" width="150">
</p>

<h1 align="center">@blaze-cache/react</h1>

React bindings for Blaze Cache — a provider, reactive value/query/async hooks and the
imperative verbs, all over the shared subscription multiplexer from
`@blaze-cache/integration-core`. Any number of components, providers and other frameworks
on the same page still hold exactly one wildcard listener per cache, and the last unmount
removes it.

## What this is (and is not)

There are two ways to put Blaze Cache in front of a React app, and they answer different
questions:

| Package                                                                              | Wraps                      | You reach for it when                                                                          |
| ------------------------------------------------------------------------------------ | -------------------------- | ---------------------------------------------------------------------------------------------- |
| [`@blaze-cache/react-query`](https://www.npmjs.com/package/@blaze-cache/react-query) | TanStack Query v5          | you already use `useQuery` and want it persisted                                               |
| [`@blaze-cache/swr`](https://www.npmjs.com/package/@blaze-cache/swr)                 | SWR                        | you already use `useSWR` and want it persisted                                                 |
| **`@blaze-cache/react`**                                                             | nothing — the cache itself | you want the cache to _be_ your data layer: subscribe by key, page a query, load tiered values |

`react-query` and `swr` mirror _those libraries'_ query caches through Blaze. This package
has no third-party query layer: `cache.set` is the write, `useBlazeValue` is the read, and
a mutation is what you make of it. If you already run TanStack Query or SWR, use their
binding instead.

## Install

```sh
npm install @blaze-cache/react   # react ^18.2 || ^19 and @blaze-cache/integration-core are peer dependencies
```

`@beta` is npm's dist-tag for prereleases; append it to install a prerelease
instead of this stable release.

- **ESM only**, `sideEffects: false`.
- No wasm, no IndexedDB, no DOM at module scope: importing this package is SSR-safe, and
  even a provider asked to `createCache` imports core's wasm-backed root only inside the
  effect that builds it.
- React 18 and 19 are both supported; the Suspense path uses no `use()`, so it behaves the
  same on either.

## Quick start

```tsx
// main.tsx
import { BlazeProvider } from '@blaze-cache/react';
import { cache } from './blaze.js'; // a cache created by @blaze-cache/core

createRoot(container).render(
  <BlazeProvider cache={cache} onError={(error, source) => report(error, source)}>
    <App />
  </BlazeProvider>,
);
```

```tsx
// App.tsx
import type { QueryValueRow } from '@blaze-cache/core';
import { useBlazeQueryState, useBlazeSet } from '@blaze-cache/react';

function Todos() {
  const todos = useBlazeQueryState<Todo>({ prefix: 'todos:', limit: 20, includeValues: true });

  return (
    <ul>
      {todos.items.map((item) => ('value' in item ? <TodoRow key={item.key} row={item} /> : null))}
    </ul>
  );
}

function TodoRow({ row }: { row: QueryValueRow<Todo> }) {
  const toggle = useBlazeSet<Todo>(row.key);
  return <li onClick={() => toggle({ ...row.value, done: !row.value.done })}>{row.value.text}</li>;
}
```

`BlazeProvider` takes either a ready-made `cache` or a `createCache` factory/options
object (with a `fallback` rendered while it resolves). Its `onError` is the single sink for
failures under the provider: a throwing listener, a failed `createCache`, a rejected
imperative verb. Without one, errors go to `console.error` and never through React's
render path.

## Hooks

| Hook                                      | What it gives you                                                                 |
| ----------------------------------------- | --------------------------------------------------------------------------------- |
| `useBlazeCache()`                         | the provider's cache and error dispatcher from context                            |
| `useBlazeValue<V>(key, options?)`         | the live value at `key`, re-rendering when (and only when) it changes             |
| `useBlazePeek<V>(key)`                    | the same read **without subscribing** — first render, a branch, an event handler  |
| `useBlazeQueryState<V>(filter, options?)` | a query page that re-runs on mutations, with `loadMore()` / `refresh()`           |
| `useBlazeAsyncValue<V>(key, options?)`    | `BlazeAsyncState<V>` for tiered mode, Suspense optional                           |
| `useBlazeSet<V>(key, options?)`           | a stable setter for one key                                                       |
| `useBlazeInvalidate()`                    | `{ key, tags, kind, all }` — the cache's invalidation surface as stable callbacks |
| `useBlazeFlush()`                         | `() => cache.flush()` for “land what is queued”                                   |

### `useBlazeValue` — by reference, never cloned

The snapshot is the cache's **live reference**, so `Object.is` bails out of re-renders and
a memoized child sees a stable prop. The subscription reads with `peek`, so StrictMode's
double render cannot move the hit rate or influence eviction.

It also passes an explicit `getServerSnapshot` that reads the **restored snapshot
overlay** — never the live cache. A server render that only ever saw restored records and
the client's hydration pass therefore return the same value: no hydration mismatch, no
post-hydration flicker. `useBlazePeek` reads through the same overlay, just without a
subscription.

On a **tiered** cache this hook reads memory only: a value that lives solely on disk
reads as `undefined`. That is exactly what `useBlazeAsyncValue` is for.

### `useBlazeQueryState` — a page that stays live

Runs a `@blaze-cache/core` query filter and re-runs it whenever a mutation could change
the result, through the shared multiplexer (not a provider-local listener). Cursors page
(`loadMore()` shows the _next_ page, it does not accumulate), and `refresh()` restarts
from page one.

Reactive queries **require `createCache({ indexes: true })`**: with indexes off the hook
throws the setup error at mount naming the option — there is no silent O(n) `fullScan`
path. In tiered mode (`{ tiered: true }`) it calls `queryAsync()` instead and the first
page arrives as `pending` until it settles.

### `useBlazeAsyncValue` — the tiered value

Returns `BlazeAsyncState<V>` — `{ status: 'pending' | 'ready' | 'error', value?, error?,
stale? }` — and the type is re-exported from this package, so a consumer never has to
import the peer just to name it:

```ts
import { useBlazeAsyncValue, type BlazeAsyncState } from '@blaze-cache/react';
```

`load` defaults to `cache.getAsync`, and a custom loader receives the key. With
`{ suspense: true }` the first load of each pending episode is kicked during render and
thrown as a promise to the nearest `<Suspense>` boundary; a load that settles without data
renders `pending` instead of suspending forever, and the hook re-suspends after the next
invalidation. One invalidation is one load, even across a re-suspend.

### Imperative verbs

`useBlazeSet` writes (options: `ttlMs`, `tags`, `sizeHint`). `useBlazeInvalidate` drops by
key, by tags, by `<binding>:<feature>` kind or everything; a failure is reported to
`onError` and resolves to an empty result rather than throwing in a handler. `useBlazeFlush`
returns `cache.flush()` as-is, so a storage failure rejects to _you_ and a plain
`try/catch` works.

## Testing

```sh
pnpm --filter @blaze-cache/react test
```

The suite mounts the real hooks in `happy-dom` under `node:test`: the shared conformance
suite (ten cases, no skips), StrictMode and concurrent-transition listener accounting
(zero listeners after unmount), the Suspense paths, and `expect-type` cases for the
generics under both `moduleResolution: bundler` and `node16`.

## Documentation

Setup and the full integration reference live in the
[repository README](https://github.com/blaze-cache/blaze-cache#readme).

## Part of Blaze Cache

- [`@blaze-cache/core`](https://www.npmjs.com/package/@blaze-cache/core) — the cache itself
- [`@blaze-cache/integration-core`](https://www.npmjs.com/package/@blaze-cache/integration-core) — the runtime this package is built on
- [`@blaze-cache/react-query`](https://www.npmjs.com/package/@blaze-cache/react-query) — TanStack Query persistence
- [`@blaze-cache/swr`](https://www.npmjs.com/package/@blaze-cache/swr) — SWR middleware + hook
- [`@blaze-cache/axios`](https://www.npmjs.com/package/@blaze-cache/axios) — HTTP adapter
- [`@blaze-cache/fetch`](https://www.npmjs.com/package/@blaze-cache/fetch) — drop-in `fetch()` replacement

## License

[MIT](https://github.com/blaze-cache/blaze-cache/blob/main/LICENSE) © Blaze Cache
