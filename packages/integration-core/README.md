<p align="center">
  <img src="https://raw.githubusercontent.com/blaze-cache/blaze-cache/main/docs/assets/blaze-cache-logo.png" alt="Blaze Cache logo" width="150">
</p>

<h1 align="center">@blaze-cache/integration-core</h1>

The framework-free runtime every Blaze Cache binding is built on: collision-free cache
keys, a tag hierarchy, one shared subscription multiplexer, the server-safe snapshot
bridge, and the conformance suite that keeps React/Vue/Svelte/Solid honest.

## What this is (and is not)

Bindings that wrap a **data library** are different from bindings that wrap the **cache**:

| Package                                                                              | Wraps                         | You reach for it when                                                                               |
| ------------------------------------------------------------------------------------ | ----------------------------- | --------------------------------------------------------------------------------------------------- |
| [`@blaze-cache/react-query`](https://www.npmjs.com/package/@blaze-cache/react-query) | TanStack Query v5             | you already use `useQuery` and want it persisted                                                    |
| [`@blaze-cache/swr`](https://www.npmjs.com/package/@blaze-cache/swr)                 | SWR                           | you already use `useSWR` and want it persisted                                                      |
| **`@blaze-cache/integration-core`**                                                  | nothing — it _is_ the runtime | you are writing (or debugging) a binding, or you want the snapshot bridge and the conformance suite |

You do **not** install this to add caching to an app. You install it because a binding
lists it as a peer dependency, because you are writing one yourself, or because you want
`makeSnapshotFromRecords()` on a server. [`@blaze-cache/react`](https://www.npmjs.com/package/@blaze-cache/react)
is the React binding built on top of it.

## Install

```sh
npm install @blaze-cache/integration-core @blaze-cache/core
```

`@beta` is npm's dist-tag for prereleases; append it to install a prerelease
instead of this stable release.

- **ESM only**, `sideEffects: false`, zero runtime dependencies beyond `@blaze-cache/core`.
- No wasm, no IndexedDB, no DOM at module scope — importing any entry point is side-effect
  free and safe during SSR.
- `@blaze-cache/integration-core` registers `Symbol.for('blaze-cache.integration-core')`
  with its version at module init; a second, differing copy throws immediately instead of
  silently diverging listener registries.

## Entry points

| Subpath                                  | Contents                                                                         | Runtime imports                                   |
| ---------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------- |
| `@blaze-cache/integration-core`          | keys, tags, async state, multiplexer, `instrumentCache`, version guard           | none (type-only)                                  |
| `@blaze-cache/integration-core/snapshot` | `makeSnapshot…` / `restoreSnapshot` / safe serialization                         | `@blaze-cache/core/shared` only — **server-safe** |
| `@blaze-cache/integration-core/testing`  | `runConformanceSuite`, `formatConformanceReport` (`instrumentCache` re-exported) | this package only                                 |

The root barrel deliberately does **not** re-export `/snapshot` or `/testing`: both are
opt-in surfaces, and a server bundle must never be one import away from the wasm-backed
root of `@blaze-cache/core`.

## Quick start

```ts
import { resolveKey, makeTag, purgeKind, subscribeValue } from '@blaze-cache/integration-core';

// 1. Keys that cannot collide: parts are escaped, so ['a:b', 'c'] ≠ ['a', 'b', 'c'].
const key = resolveKey(['react', 'user', 42]); // 'react:user:42'

// 2. Tags form a path, so a purge can never escape its own branch.
const routeTag = makeTag('react', 'next', 'route'); // 'react:next:route'
purgeKind(cache, 'react:next'); // removes react:next and react:next:route
purgeKind(cache, 'react:next:route'); // removes react:next:route — never its parent

// 3. One subscription per key, delivered through a single shared listener per cache.
const stop = subscribeValue(cache, key, (value) => render(value));
stop(); // the last unsubscribe removes the cache's wildcard listener entirely
```

### One listener per cache, not per hook

`subscribeValue`, `subscribeTag`, `subscribeQuery` and `subscribeAsyncValue` are views
over **one** refcounted wildcard listener held in a `WeakMap` keyed by the cache. A page
with three providers, five hooks and a devtools panel pays for one listener, and the
Rust drop log returns to exactly its prior state when the last view detaches.

- **Throttling** — `throttleMs: 0` (default) batches a synchronous burst into one
  microtask; a positive value batches into one trailing timer.
- **Stable identity** — a listener is called only when something observable changed, and
  receives the _previous_ object when it did not. That is what lets
  `useSyncExternalStore` bail out instead of re-rendering forever.
- **Error isolation** — a throwing listener is reported through `onError` (or
  `console.error`); its peers still run.
- **`read()` never moves the hit rate** — views use `peek`, so StrictMode's double render
  cannot influence eviction.

### Async state and the eviction rule

```ts
import { subscribeAsyncValue, type BlazeAsyncState } from '@blaze-cache/integration-core';

const stop = subscribeAsyncValue(cache, key, setState, {
  load: (k) => cache.getAsync(k), // tiered mode: disk is the source of truth
});
```

`BlazeAsyncState<V>` is `{ status: 'pending' | 'ready' | 'error', value?, error?, stale? }`
— one shape every binding maps onto its own primitive, so the semantics cannot drift:

- **`evict`** — the cache dropped it to stay in capacity, disk still has it: keep
  `value`, set `stale: true`, refresh in the background.
- **`invalidate` / `delete` / `expire` / …** — the data is gone: drop to `pending`.
- **`remote-invalidate` / `remote-rotate`** — anything may have moved: keep `value`,
  set `stale: true`.

## Snapshot bridge

The server has no cache. It passes plain records; the client stages them beside its cache
and reads through them:

```ts
// server — no wasm, no cache, no IndexedDB
import { makeSnapshotFromRecords, stringifySnapshot } from '@blaze-cache/integration-core/snapshot';

const snapshot = makeSnapshotFromRecords(
  rows.map((row) => ({
    key: resolveKey(['next', 'route', row.slug]),
    value: row,
    tags: ['next:route'],
  })),
  { limit: 500 },
);
`<script type="application/json" id="blaze-cache">${stringifySnapshot(snapshot)}</script>`;
```

```ts
// client
import { restoreSnapshot, readThrough } from '@blaze-cache/integration-core/snapshot';

restoreSnapshot(cache, JSON.parse(payload)); // insert-if-absent, before first paint
readThrough(cache, key); // cache first, restored snapshot second
```

- **Restores are not writes.** Records go into an overlay held _beside_ the cache — never
  `persistence.save`, never a multi-tab publish. Insert-if-absent means newer IndexedDB
  data wins automatically, with no clock comparison.
- **Redaction is deny-unless-allow-listed** on top of `REDACT_KEY_PATTERNS` from
  `@blaze-cache/core/shared`. `allow` is the only override; `allow: [/.+/]` is the
  documented (and greppable) way to turn it off.
- **Safe serialization** escapes `</`, `<!--`, U+2028 and U+2029 after `JSON.stringify`,
  and embeds as `application/json` — never inline JS.
- **Unknown schema versions degrade to "no snapshot"** on both sides: `parseSnapshot`
  returns `null`, `restoreSnapshot` returns `reason: 'unsupported-version'` and stages
  nothing.

## Conformance harness

Every binding implements a ~50-line adapter and runs the same ten cases, so a regression
in teardown or identity fails one suite instead of five:

```ts
import {
  runConformanceSuite,
  formatConformanceReport,
} from '@blaze-cache/integration-core/testing';

const report = await runConformanceSuite(
  {
    id: 'react',
    cache,
    mount: async (initial) => {
      /* render the hook, return { read, mutate, unmount } */
    },
  },
  { throwOnFail: false },
);
assert.equal(report.failed, 0, formatConformanceReport(report));
```

`identity`, `zero-listeners`, `throttling`, `purge-scope`, `error-isolation`,
`snapshot-skew`, `async-state`, `evict-vs-invalidate`, `devtools-coexistence` and
`multiplexer-refcount`. Each case cleans up after itself, so a run leaves the cache
exactly as it found it.

## API reference

| Area          | Exports                                                                                                                                                                                                                    |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity      | `INTEGRATION_CORE_VERSION`, `assertSingleInstance`, `integrationCoreRegistration`                                                                                                                                          |
| Keys          | `resolveKey`, `parseKey`, `makeStamp` (`KeyPart`, `StampDefaults`, `WriteStamp`)                                                                                                                                           |
| Tags          | `makeTag`, `childTag`, `isUnderTag`, `tagsUnder`, `purgeKind`, `purgeFramework`, `TAG_SEPARATOR`                                                                                                                           |
| Async         | `BlazeAsyncState`, `reduceAsyncState`, `readAsyncState`, `pendingState`, `readyState`, `errorState`, `sameAsyncState`, `isBlazeAsyncState`                                                                                 |
| Subscriptions | `subscribeValue`, `subscribeTag`, `subscribeQuery`, `subscribeAsyncValue`, `emitCacheEvent`, `multiplexerStats`, `instrumentCache`, `readQueryState`, `queryFilterKey`                                                     |
| Snapshot      | `makeSnapshotFromRecords`, `makeSnapshot`, `restoreSnapshot`, `readRestored`, `readThrough`, `restoredKeys`, `restoredRecords`, `clearRestored`, `stringifySnapshot`, `embedSnapshot`, `parseSnapshot`, `SNAPSHOT_VERSION` |
| Testing       | `runConformanceSuite`, `formatConformanceReport`, `instrumentCache`, `CONFORMANCE_CASE_NAMES`, `ConformanceError`                                                                                                          |

## Documentation

Setup and the full integration reference live in the
[repository README](https://github.com/blaze-cache/blaze-cache#readme).

## Part of Blaze Cache

- [`@blaze-cache/core`](https://www.npmjs.com/package/@blaze-cache/core) — the cache itself
- [`@blaze-cache/react`](https://www.npmjs.com/package/@blaze-cache/react) — React hooks (built on this package)
- [`@blaze-cache/axios`](https://www.npmjs.com/package/@blaze-cache/axios) — HTTP adapter
- [`@blaze-cache/fetch`](https://www.npmjs.com/package/@blaze-cache/fetch) — drop-in `fetch()` replacement
- [`@blaze-cache/react-query`](https://www.npmjs.com/package/@blaze-cache/react-query) — TanStack Query persistence
- [`@blaze-cache/swr`](https://www.npmjs.com/package/@blaze-cache/swr) — SWR middleware + hook

## License

[MIT](https://github.com/blaze-cache/blaze-cache/blob/main/LICENSE) © Blaze Cache
