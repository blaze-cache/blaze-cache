<p align="center">
  <img src="https://raw.githubusercontent.com/blaze-cache/blaze-cache/main/docs/assets/blaze-cache-logo.png" alt="Blaze Cache logo" width="150">
</p>

<h1 align="center">@blaze-cache/solid</h1>

Solid bindings for Blaze Cache — a **client-only** provider and signal-backed value, query
and async accessors over the shared subscription multiplexer from
`@blaze-cache/integration-core`. Any number of components on the same page still hold
exactly one wildcard listener per cache, and disposing the last owner removes it.

## What this is (and is not)

Solid is the one binding with **no server half**. Every entry point checks `isServer` from
`solid-js/web` first and throws during a server render instead of half-working:

| This package                                           | Not this package                                                                       |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| a browser app: `render()`, signals, `onCleanup`        | `renderToString()` — **not supported**, by contract                                    |
| one provider, accessors scoped to their reactive owner | SolidStart — a 0.7.0 target, out of scope here                                         |
| `solid-js` ^1.9.0                                      | Solid 2.x — 2.0 dropped `solid-js/web`, which is where the guard reads `isServer` from |

Importing the package is inert (no wasm, no IndexedDB, no DOM at module scope); it is
_calling_ into it that is guarded — see [Client-only by contract](#client-only-by-contract).

Like every binding in the 0.6.0 line, it wraps **the cache itself**, not a query library:
`cache.set` is the write and the accessors are the read. If you already run TanStack
Query or SWR, their adapters —
[`@blaze-cache/react-query`](https://www.npmjs.com/package/@blaze-cache/react-query) and
[`@blaze-cache/swr`](https://www.npmjs.com/package/@blaze-cache/swr) — mirror _those
libraries'_ query caches through Blaze and are the better fit.

## Install

```sh
npm install @blaze-cache/solid   # solid-js ^1.9.0 and @blaze-cache/integration-core are peer dependencies
```

`@beta` is npm's dist-tag for prereleases; append it to install a prerelease
instead of this stable release.

- **ESM only**, `sideEffects: false`.
- Read paths hand back the cache's **own reference** — Solid signals compare by reference,
  so identity is preserved without a clone or a proxy.
- Every accessor registers `onCleanup` with the owner that created it; tearing the owner
  down releases the subscription.

## Quick start

```tsx
// main.tsx
import { render } from 'solid-js/web';

import { BlazeProvider } from '@blaze-cache/solid';

import App from './App.js';
import { cache } from './blaze.js'; // a cache created by @blaze-cache/core

render(
  () => (
    <BlazeProvider cache={cache} onError={(error, source) => report(error, source)}>
      <App />
    </BlazeProvider>
  ),
  rootEl, // wherever Solid's render() mounts
);
```

```tsx
// App.tsx
import { For } from 'solid-js';
import { createBlazeQuery, useBlaze } from '@blaze-cache/solid';

function Todos() {
  const { cache } = useBlaze<Todo>();
  const todos = createBlazeQuery<Todo>({ prefix: 'todos:', limit: 20, includeValues: true });

  return (
    <ul>
      <For each={todos().items}>
        {(item) =>
          'value' in item && (
            <li onClick={() => cache.set(item.key, { ...item.value, done: !item.value.done })}>
              {item.value.text}
            </li>
          )
        }
      </For>
    </ul>
  );
}
```

`BlazeProvider` takes a ready-made `cache` (unlike the React binding there is no async
factory/fallback form — a cache that resolves later has no Suspense to wait in). Its
`onError` is the single sink for failures under the provider: a throwing listener, a
rejected delivery, an imperative verb that failed. Without one, errors go to
`console.error`.

## Exports

| Export                          | What it is                                                           |
| ------------------------------- | -------------------------------------------------------------------- |
| `BlazeProvider`                 | the context hand-off; takes a ready-made cache                       |
| `useBlaze()`                    | the installed context — throws with an actionable error when missing |
| `createBlazeValue<V>(key)`      | the live value at `key` as an `Accessor<V \| undefined>`             |
| `createBlazeQuery<V>(filter)`   | a live page as an `Accessor`, with `loadMore()` / `refresh()`        |
| `createBlazeAsyncValue<V>(key)` | `BlazeAsyncState<V>` as an `Accessor`, for tiered mode               |

### `createBlazeValue` — by reference, never cloned

The accessor's value is the cache's **live reference**: a write of a new object updates the
signal, an unrelated key changes nothing, and the `same object` badge in the
`examples/solid` app is literally `cache.peek(key) === value()`. Solid signals
bail out of notifications when the reference is unchanged, so identity does the work a
comparison would.

The seed reads through the restored-snapshot overlay (cache first, overlay second) — so a
restored record counts as `ready` before the client has written anything — and every later
read is a `peek`: none of it moves the hit rate or influences eviction. On a **tiered** cache this accessor reads memory only: a value that
lives solely on disk reads as `undefined` — that is exactly what `createBlazeAsyncValue` is
for.

### `createBlazeQuery` — a page that stays live

Runs a `@blaze-cache/core` query filter and re-runs it whenever a mutation could change the
result, through the shared multiplexer. Cursors page (`loadMore()` shows the _next_ page, it
does not accumulate) and `refresh()` restarts from page one.

The filter may be a plain object or an **accessor** — pass `() => ({ prefix, limit: pageSize() })`
when it depends on reactive state and the subscription follows it. The filter's _content_
is the subscription identity: a fresh but equivalent object never resubscribes, a change of
content does.

Reactive queries **require `createCache({ indexes: true })`**: with indexes off the accessor
throws core's setup error at creation naming the option — never a silent O(n) `fullScan`,
never an empty page dressed up as "no results". In tiered mode (`{ tiered: true }`) it calls
`queryAsync()` instead and the first page arrives as `pending` until it settles.

### `createBlazeAsyncValue` — the tiered value

Returns `BlazeAsyncState<V>` — `{ status: 'pending' | 'ready' | 'error', value?, error?, stale? }`
— with the eviction rule built in: a value the cache dropped to stay in capacity keeps its
`value` and sets `stale: true` (show it, refresh in the background), while an invalidation
drops to `pending`. Render `stale` state — it is still renderable.

```ts
import { createBlazeAsyncValue, type BlazeAsyncState } from '@blaze-cache/solid';
```

State is shared per (cache, key): two accessors on the same key hold one holder, one loader
and one in-flight request, a late subscriber converges immediately with the holder's current
state, and disposing the last owner releases all of it. `load` defaults to `cache.getAsync`
— without a loader a disk-only value would sit in `pending` until a write lands — and a
custom loader receives the key.

There is **no `suspense` option**: Solid's `<Suspense>` pairs with `createResource`, and
this accessor is a plain signal over the shared machine, so branch on `status` instead:

```tsx
const profile = createBlazeAsyncValue<Profile>('profile', { load: loadProfile });

<Show when={profile().status === 'ready' ? profile().value : undefined} fallback={<p>Loading…</p>}>
  {(value) => <p>{value().name}</p>}
</Show>;
```

## Client-only by contract

Every public entry point calls the guard **first**, before a subscription, a signal or a
cache read:

```
[blaze-cache] useBlaze() is client-only — @blaze-cache/solid refuses to run during a
server render. Render this component in the browser (or drop this binding and use the
cache's snapshot subpath on the server).
```

That makes `renderToString()` with this binding an immediate, explained failure rather than
a half-rendered page. The guard is tested by spawning a child process _without_
`--conditions=browser`, so `solid-js/web` resolves to the server build and `isServer` is
`true` — the one condition the main suite (which runs as a browser build by design) cannot
create from inside itself.

## Cleanup and failures

- Every accessor registers `onCleanup` with its owner: a component unmount or a disposed
  `createRoot` removes its view, and the multiplexer detaches at the last one. The
  conformance suite asserts the listener state after teardown equals the state before.
- A failing delivery is contained per subscription: it goes to the accessor's `onError`,
  then the provider's, with source `'listener'` or `'view'` — peers keep running.
- `useBlaze()` outside a provider throws an error that names the provider and the reactive
  owner requirement; a indexes-off query throws core's setup error at creation.

## Imperative verbs

Solid has no imperative hooks — the context hands you the instance, and the verbs live on
it: `cache.set`, `cache.delete`, `cache.invalidateTags`, `cache.clear`, `cache.flush`, plus
`purgeKind(cache, '<binding>:<feature>')` from `@blaze-cache/integration-core`. Wrap a call
in your own `try/catch` and report through `onError(error, 'imperative')` if it runs in an
event handler, as the `examples/solid` app does.

## Testing

```sh
pnpm --filter @blaze-cache/solid test
```

Eighteen tests over the real wasm cache: the shared conformance suite (ten cases, run
twice, zero residue), value/query/async behaviour including converge-on-subscribe and the
cursor discipline, the package shape (one entry point, peer/dependency split, no wasm,
IndexedDB or DOM in any shipped module, `@blaze-cache/core` never reached), the server
guard's child process, and `expect-type` contracts under **both** `moduleResolution:
bundler` (workspace sources) and `node16` (the built `exports` map).

## Documentation

Setup and the full integration reference live in the
[repository README](https://github.com/blaze-cache/blaze-cache#readme).

## Part of Blaze Cache

- [`@blaze-cache/core`](https://www.npmjs.com/package/@blaze-cache/core) — the cache itself
- [`@blaze-cache/integration-core`](https://www.npmjs.com/package/@blaze-cache/integration-core) — the runtime this package is built on
- [`@blaze-cache/react`](https://www.npmjs.com/package/@blaze-cache/react) — React bindings
- [`@blaze-cache/vue`](https://www.npmjs.com/package/@blaze-cache/vue) — Vue bindings
- [`@blaze-cache/svelte`](https://www.npmjs.com/package/@blaze-cache/svelte) — Svelte bindings
- [`@blaze-cache/sveltekit`](https://www.npmjs.com/package/@blaze-cache/sveltekit) — SvelteKit SSR wiring
- [`@blaze-cache/axios`](https://www.npmjs.com/package/@blaze-cache/axios) — HTTP adapter
- [`@blaze-cache/fetch`](https://www.npmjs.com/package/@blaze-cache/fetch) — drop-in `fetch()` replacement

## License

[MIT](https://github.com/blaze-cache/blaze-cache/blob/main/LICENSE) © Blaze Cache
