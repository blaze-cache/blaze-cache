<p align="center">
  <img src="docs/assets/blaze-cache-logo.png" alt="Blaze Cache logo" width="150">
</p>

<h1 align="center">Blaze Cache</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@blaze-cache/core"><img src="https://img.shields.io/npm/v/@blaze-cache/core?label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@blaze-cache/core"><img src="https://img.shields.io/npm/dm/@blaze-cache/core?label=downloads" alt="npm monthly downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/blaze-cache/blaze-cache?label=license" alt="MIT license"></a>
</p>

A full-featured client-side cache for the browser: TTL, tags, SIEVE eviction, and IndexedDB persistence, powered by Rust and WebAssembly.

The hot path — storage, TTL bookkeeping, tag indexing and eviction — runs in Wasm.
The TypeScript layer adds the browser glue: one-time module initialisation, optional
IndexedDB persistence, an axios adapter, drop-in `fetch()`, `ky`, and `ofetch` wrappers, and
TanStack Query and SWR integrations.

```ts
import { createCache } from '@blaze-cache/core';

const cache = await createCache({ capacity: 1000, persistence: { namespace: 'app' } });

cache.set('user:42', { name: 'Ada' }, { ttlMs: 30_000, tags: ['user:42'] });

cache.get('user:42'); // { name: 'Ada' } — counted as a hit
cache.invalidateTags('user:42'); // removes it, synchronously, and syncs IndexedDB
```

Reads and writes are **synchronous**: the wasm module is instantiated once during
`createCache()`, so the hot path never allocates a `Promise`.

## Contents

- [Packages](#packages)
- [Installation](#installation)
- [Setup](#setup)
  - [1. Create the cache](#1-create-the-cache)
  - [2. Cache HTTP responses (optional)](#2-cache-http-responses-optional)
  - [3. Mirror TanStack Query (optional)](#3-mirror-tanstack-query-optional)
  - [4. Read through it](#4-read-through-it)
  - [Teardown](#teardown)
- [Why Wasm](#why-wasm)
- [Core concepts](#core-concepts)
  - [TTLs](#ttls)
  - [Tags](#tags)
  - [Eviction](#eviction)
  - [Introspection](#introspection)
  - [Values](#values)
  - [Stats](#stats)
  - [Events](#events)
  - [Subscriptions](#subscriptions)
  - [Indexed queries](#indexed-queries)
  - [API at a glance](#api-at-a-glance)
- [Persistence](#persistence)
  - [The control API: `cache.persistence`](#the-control-api-cachepersistence)
  - [Accounts and logout/login](#accounts-and-logoutlogin)
  - [Schema versioning](#schema-versioning)
  - [Multiple tabs](#multiple-tabs)
  - [Tiered offline storage](#tiered-offline-storage)
- [Devtools](#devtools)
  - [In-app panel](#in-app-panel)
  - [Headless hook](#headless-hook)
- Integrations
  - [axios](#axios)
  - [fetch](#fetch)
  - [ky](#ky)
  - [ofetch](#ofetch)
  - [TanStack Query](#tanstack-query)
    - [Full API](#full-api)
    - [Round trip](#round-trip)
- [Framework bindings](#framework-bindings)
- [Sharing one cache](#sharing-one-cache)
- [Loading the wasm](#loading-the-wasm)
  - [Default: let the package resolve it](#default-let-the-package-resolve-it)
  - [Explicit URL: `wasmUrl`](#explicit-url-wasmurl)
  - [Precompiled: `module`](#precompiled-module)
  - [Custom loader: `instantiate`](#custom-loader-instantiate)
  - [Choosing a source](#choosing-a-source)
  - [Bundler import table](#bundler-import-table)
- [Repository layout](#repository-layout)
- [Development](#development)
- [Benchmarks](#benchmarks)

## Packages

| Package                                                      | Purpose                                                                                   |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| [`@blaze-cache/core`](packages/core)                         | The cache itself: SIEVE eviction, TTLs, tags, stats, IndexedDB persistence                |
| [`@blaze-cache/axios`](packages/axios)                       | An axios adapter that caches HTTP responses (honouring `Cache-Control`)                   |
| [`@blaze-cache/fetch`](packages/fetch)                       | A drop-in `fetch()` replacement with automatic HTTP caching                               |
| [`@blaze-cache/ky`](packages/ky)                             | A `ky.extend` hook (`beforeRequest`/`afterResponse`) that caches HTTP responses           |
| [`@blaze-cache/ofetch`](packages/ofetch)                     | Caches `ofetch`/`$fetch` responses with the same `Cache` (`HIT`/`MISS`, `Cache-Control`)  |
| [`@blaze-cache/react-query`](packages/react-query)           | TanStack Query v5 mirror + a `useQuery` that paints instantly from cache                  |
| [`@blaze-cache/swr`](packages/swr)                           | SWR middleware + `useSWR` that paints instantly from cache and persists fetches           |
| [`@blaze-cache/integration-core`](packages/integration-core) | The framework-free runtime every binding shares: keys, tags, multiplexer, snapshot bridge |
| [`@blaze-cache/react`](packages/react)                       | React provider and reactive value/query/async hooks over the shared multiplexer           |
| [`@blaze-cache/next`](packages/next)                         | Next.js App Router: server snapshot into the client cache, hydration gate, tagged fetch   |
| [`@blaze-cache/vue`](packages/vue)                           | Vue 3.5 composables (`useBlazeValue`, `useBlazeQuery`) over one shared plugin             |
| [`@blaze-cache/pinia`](packages/pinia)                       | Pinia stores backed by the cache — bidirectional over one key, across tabs                |
| [`@blaze-cache/svelte`](packages/svelte)                     | Svelte 5 `blazeStore` / `blazeQueryStore`, runes and classic stores                       |
| [`@blaze-cache/sveltekit`](packages/sveltekit)               | SvelteKit SSR split: `hooks.client.ts` init, layout hand-off, server facade               |
| [`@blaze-cache/solid`](packages/solid)                       | Solid 1.9 signals, client-only by contract (throws during a server render)                |
| [`@blaze-cache/devtools`](packages/devtools)                 | Zero-cost observability: registry, versioned snapshots, safe summaries, live event feed   |
| [`@blaze-cache/devtools-react`](packages/devtools-react)     | React panel + headless `useDevtools()` hook, tab-attributed actions and paged entry table |

## Installation

Install the cache itself, then add only the integrations you use:

```sh
npm install @blaze-cache/core          # stable — 0.5.0
npm install @blaze-cache/axios         # stable — 0.5.0
npm install @blaze-cache/fetch         # stable — 0.5.0
npm install @blaze-cache/ky            # stable — 0.5.0
npm install @blaze-cache/ofetch        # stable — 0.5.0
npm install @blaze-cache/react-query   # stable — 0.5.0
npm install @blaze-cache/swr           # stable — 0.5.0
```

`pnpm add …` and `yarn add …` are equivalent. These commands install the stable
0.5.0 line; append `@rc` or `@beta` to any of them to install a prerelease instead.

The framework bindings are on the **0.6.0 line**, which has no stable release yet —
append `@rc` for the release candidate (`@beta` for the earlier beta line):

```sh
npm install @blaze-cache/react@rc
npm install @blaze-cache/next@rc
npm install @blaze-cache/vue@rc
npm install @blaze-cache/pinia@rc
npm install @blaze-cache/svelte@rc
npm install @blaze-cache/sveltekit@rc
npm install @blaze-cache/solid@rc
```

Every binding also peers on `@blaze-cache/integration-core`; npm 7+ and pnpm install that
peer for you.

| Package                    | Expects as a peer dependency                    |
| -------------------------- | ----------------------------------------------- |
| `@blaze-cache/core`        | —                                               |
| `@blaze-cache/axios`       | `axios` ≥ 1.7                                   |
| `@blaze-cache/fetch`       | — (any `fetch`-shaped function)                 |
| `@blaze-cache/ky`          | `ky` ≥ 1.14 (v1 or v2 — one hook supports both) |
| `@blaze-cache/ofetch`      | `ofetch` ≥ 1.0                                  |
| `@blaze-cache/react-query` | `@tanstack/react-query` ≥ 5                     |
| `@blaze-cache/swr`         | `swr` ≥ 2                                       |

npm 7+ and pnpm install peers automatically; yarn classic users need them explicitly.

Three things to know up front:

- **Nothing extra to download.** The `.wasm` binary ships inside `@blaze-cache/core` —
  no CDN configuration, no separate asset package. [Loading the wasm](#loading-the-wasm)
  shows how your bundler resolves it.
- **Types are bundled — no `@types/*` to install.** Every package ships its own `.d.ts`
  through `exports.types`, so `tsc` and editors resolve them under any `moduleResolution`.
  There is no `@types/blaze-cache/*` and none is needed; skip `@types/axios` too (it is a
  deprecated stub — axios carries its own types, and so does TanStack Query). The only
  type packages a consumer needs are the ones its stack already requires, such as
  `@types/react` for React apps.
- **ESM only, browser only.** Every package publishes `"type": "module"` with an `import`
  entry point, so `require()` fails by design. Node/SSR targets are deliberately out of
  scope.

## Setup

Wire the cache once at your entry point, then share it with every integration.

### 1. Create the cache

```ts
// src/blaze.ts
import { createCache } from '@blaze-cache/core';

export const cache = await createCache({
  capacity: 1000,
  persistence: { namespace: 'my-app' },
});
```

That is the whole default path: the package fetches the `.wasm` shipped inside itself,
streams it into `WebAssembly.instantiateStreaming` when the server allows it, and reuses
one load for every `createCache()` on the page. Top-level `await` is fine in any ESM
module: the wasm is instantiated during `createCache()`, so every `get`/`set` after it
resolves is synchronous. Only when the binary lives somewhere else do you say so — pass
`wasmUrl` (see [Loading the wasm](#loading-the-wasm)):

```ts
export const cache = await createCache({
  capacity: 1000,
  wasmUrl: '/assets/blaze_cache_wasm_bg.wasm',
});
```

With `persistence` enabled, `createCache()` hydrates from IndexedDB before it resolves, so data
written by the previous session is readable on the very next line. A row that no longer
matches the record shape — an older package version, another tab, a flaky adapter — is
skipped individually and reported once, so one bad row costs that row rather than the
whole hydration.

### 2. Cache HTTP responses (optional)

```ts
// src/api.ts
import axios from 'axios';
import { installBlazeCache } from '@blaze-cache/axios';
import { cache } from './blaze.js';

export const api = axios.create({ baseURL: '/api' });

installBlazeCache(api, { cache, ttlMs: 30_000 });
```

Every `GET` now checks the cache first; responses carry an `x-blaze-cache: HIT | MISS`
header so you can see the behaviour in the network tab.

### 3. Mirror TanStack Query (optional)

```ts
// src/queryClient.ts
import { createBlazeQueryClient } from '@blaze-cache/react-query';
import { cache } from './blaze.js';

export const queryClient = createBlazeQueryClient({ cache });
```

```tsx
// src/main.tsx
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from './queryClient.js';

createRoot(container).render(
  <QueryClientProvider client={queryClient}>
    <App />
  </QueryClientProvider>,
);
```

### 4. Read through it

```tsx
const todos = useBlazeQuery(cache, {
  queryKey: ['todos'],
  queryFn: () => api.get('/todos').then((response) => response.data),
});
```

A previously mirrored query is injected as `initialData` **with its original
`dataUpdatedAt`**, so the first paint after a reload is instant while TanStack still
considers it stale and refetches in the background.

### Teardown

Persistence flushes itself on `pagehide` and `visibilitychange`, so most apps never think
about it. When you do need to tear down explicitly (a test harness, a hard reset):

```ts
await cache.dispose(); // flushes pending writes, then frees the wasm memory
```

The instance is unusable afterwards — call `createCache()` again for a fresh one.
Overlapping calls are safe: the first `dispose()` owns the teardown and every later caller
— a `pagehide` handler racing your own `await`, an un-awaited second call — awaits that
same promise instead of flushing and freeing the wasm memory twice.
Teardown happens even when that last flush fails: the timers, listeners and wasm memory
are still released, and the storage error is rethrown to you afterwards, so a full disk
cannot leak the instance. Every event listener is dropped with the rest — though it costs
nothing to call `on`/`off` on the disposed instance: registration is inert, never a crash.

## Why Wasm

A cache is a data-structure problem, not a DOM problem. Moving it into Rust buys:

- **Predictable eviction.** SIEVE is a scan-resistant, O(1)-amortised algorithm with a
  tiny memory footprint — no JS object churn, no `WeakRef` heuristics.
- **Real data structures.** A slab allocator plus a hash index means lookups are a
  single map hit, and entries are nodes in a queue rather than scattered objects.
- **A tested core.** The eviction, TTL and tag logic is unit-tested in Rust
  (`cargo test --workspace`), independent of any browser or bundler.

## Core concepts

### TTLs

```ts
cache.set('token', value, { ttlMs: 60_000 }); // expires after a minute
cache.set('user', value); // no TTL — lives until evicted
```

Expiry is **lazy**: an expired entry stops being visible immediately (`get`, `has`,
`entry` all see through it), and its slot is reclaimed either by `prune()` or when
eviction reaches it. `stats().expirations` counts entries that expired rather than
being explicitly removed.

A `ttlMs` of `0` (or any non-positive or non-finite value) means _no expiry_. This
matches the Rust core, where `Duration::ZERO` is treated as "unbounded". The same holds
for a TTL so far out that it overflows the monotonic clock: it reads as "never expires"
rather than raising. A _positive_ value below a millisecond is rounded **up** to 1 ms, so
the shortest TTL you can ask for is one tick — not, as a truncating conversion would make
it, forever.

### Tags

Tags turn a lookup into a group invalidation:

```ts
cache.set('user:1', ada, { tags: ['user:1', 'profile'] });
cache.set('user:2', grace, { tags: ['user:2', 'profile'] });

cache.invalidateTags('profile'); // ['user:1', 'user:2'] — deduplicated, in queue order
```

Writing a key **replaces** its tag set; there is no partial merge. Tag ids are
monotonic and never reused, so invalidation is a set difference rather than a scan — and
because names are interned into a ~4.3-billion-entry id space that is never recycled
within a process, a bounded vocabulary (`'user:42'`, `'profile'`) beats per-object UUIDs.

### Eviction

`capacity` bounds the number of entries. The wasm binding normalises it before it is used
— below `1` clamps up, above `1_000_000` clamps down, and a non-finite value falls back to
the default — so `capacity()` always reports a number inside that range. When the bound is
reached, SIEVE evicts the oldest entry that has not been read since the last eviction pass
— entries you actually read are protected, which makes the cache scan-resistant.

A write never evicts itself: capacity is freed **before** the new entry is published.

`get()` and `touch()` are what mark an entry as used; `peek()` deliberately does not, so
polling a key can never turn it into an eviction-proof resident.

With [tiered offline storage](#tiered-offline-storage) enabled, the same bound applies to
the in-memory **working set**: memory may drop an entry that still exists on disk, and
`getAsync()` reads it back — eviction stops meaning loss.

### Introspection

Five reads answer "what is in there, and for how long?" — none of them counts a hit or
a miss. All are available in the Rust core (`blaze-cache-core`) and exposed through the
wasm bindings as of `0.3.0`:

```ts
const cache = await createCache({ capacity: 1000 });

cache.set('user', data, { ttlMs: 30_000 });

cache.size(); // 1 — non-expired entries only
cache.capacity(); // 1000

cache.peek('user'); // data (no hit recorded)
cache.get('user'); // data (hit recorded)

cache.ttl('user'); // e.g. 28400
cache.touch('user', { ttlMs: 60_000 }); // refresh TTL to 60s
```

- **`size()`** counts entries that are present _and_ unexpired, so it always agrees with
  `keys()` and `entries()`. `stats().size` is the raw slab count and may still hold slots
  that expired but have not been pruned — `prune()` is what closes that gap.
- **`peek()`** is `get()` without the paperwork: no hit or miss, no eviction protection,
  nothing reclaimed. Use it for "is this here?" checks that must not move the hit rate.
- **`ttl()`** returns `undefined` for both _never expires_ and _not here_ — the first lives
  until it is evicted, the second will never be found again.
- **`touch()`** marks the entry used for SIEVE (exactly what a read grants, so it survives
  the next eviction pass) and rewrites the deadline when `ttlMs` is passed. Omit `ttlMs` to
  leave it alone, pass `0` to drop it, and note that it returns `false` for a missing or
  already expired key. The stored value is never changed.

### Values

Values are handed back **by reference**: the object you pass to `set` is the very object
that `get`, `peek`, `entry` and `entries` return later. Mutating either one silently
rewrites the cache — and, after the next flush, the persisted row — with no error and no
warning. Treat values living in the cache as read-only: clone on the way _out_
(`structuredClone(cache.get(key))`) before editing, or clone on the way _in_ if you want
to keep mutating your own copy.

The sharing is deliberate, not an oversight: the hot path never clones or serialises a
value, which is what keeps `get`/`set` allocation-free. The contract is ownership
transfer, not deep-copy semantics.

#### Opt-in storage modes

Two 0.4.0 capabilities sit alongside the default, both off unless you ask:

- **Binary values (zero-copy reads).** `cache.setBytes(key, arrayBufferView, options?)`
  reserves a region in Wasm linear memory, copies the raw bytes into it once, and stores the
  `(offset, length)` pair as the value. `cache.getBytes(key)` returns a `Uint8Array` **view**
  onto that region — no copy, no serialisation. Views are short-lived: `memory.grow` detaches
  them and an evicted region may be reused, so use `cache.getBytesCopy(key)` for a snapshot
  you need to keep. `set`/`get` keep working exactly as before in the same cache.
- **JS-authoritative values.** `createCache({ storage: 'js' })` leaves keys, TTL, tags, SIEVE
  and stable entry ids in Wasm, but moves the values into a JS `Map<id, V>`. Hot reads call
  Wasm by id, so no key string is marshalled. Events, tag invalidation, `entry()`/`entries()`,
  statistics and persistence behave identically; the only ownership change is _where the value
  lives_. Measure before enabling — see
  [`docs/benchmarks/RESULTS.md`](docs/benchmarks/RESULTS.md#stage-2-measured-deltas): on the
  Stage 1 workloads the JS store is **slower** than the default, because the key scratch
  already removed the cost this mode was meant to avoid.

### Stats

```ts
cache.stats();
// { hits, misses, evictions, expirations, invalidations, size, capacity, hitRate }
```

`has()`, `entry()`, `peek()` and `ttl()` deliberately do _not_ touch statistics or eviction
state — they are the non-observing reads, useful for persistence and for UI checks.

### Events

Everything the cache does can be observed through a typed event system. `on(type, listener)`
subscribes to one event type, `on(listener)` subscribes to **all** of them (wildcard), both
return their own unsubscribe function, and `once` / `off` complete the API:

```ts
const cache = await createCache({ capacity: 2 });

// One event type — the payload is typed to exactly that event.
const offEvict = cache.on('evict', ({ key, value }) => {
  console.log('the cache dropped', key, value);
});

// Wildcard: every event, payload the full union (narrow on `event.type`).
cache.on((event) => {
  if (event.type === 'hit') console.log('hit', event.key, event.value);
});

const offClear = cache.once('clear', () => console.log('first clear, only once'));

cache.off('evict'); // every `evict` listener
cache.off(); // every listener, period
offEvict(); // …or just this one handle (idempotent)
offClear(); // …and cancels the `once` if it has not fired yet
```

| Event        | Emitted when                                      | Payload        |
| ------------ | ------------------------------------------------- | -------------- |
| `set`        | a key was stored (insert or replace)              | `key`          |
| `delete`     | a key was removed and was present                 | `key`          |
| `clear`      | the cache was emptied                             | —              |
| `invalidate` | `invalidateTags()` removed entries                | `keys`         |
| `prune`      | `prune()` removed expired entries                 | `keys`         |
| `touch`      | `touch()` renewed a live entry's deadline         | `key`          |
| `evict`      | the core dropped an entry to stay within capacity | `key`, `value` |
| `expire`     | the core reclaimed an entry whose TTL elapsed     | `key`, `value` |
| `hit`        | `get()` / `getMany()` found a live entry          | `key`, `value` |
| `miss`       | a lookup found nothing (absent or expired)        | `key`          |

Eight of those are raised in TypeScript around the call you made. `evict` and `expire` are
the exception — capacity sweeps and TTL reclamation happen _inside_ the Rust core, mid-`set`
or lazily during a `get`, where no JavaScript exists to observe them. For those the core
keeps an opt-in **drop log**: the first listener interested in `evict`/`expire` (typed or
wildcard) switches it on through the wasm binding, and after each operation that can
reclaim memory the cache drains it and emits one event per dropped entry — with the `value`
you would have read a moment earlier. With no such listener the log stays off and the hot
path pays a single predictable branch. Drains run after `get`, `getMany`, `set` and
`setMany`; `evict`/`expire` events land right after the operation that caused them.

Listeners run synchronously and in registration order (typed listeners first, wildcards
last), a throwing listener is logged and skipped — never able to undo or block a mutation —
and reads that record nothing (`peek`, `has`, `ttl`, `size`, `keys`, `entry`) emit nothing.
Delivery walks a snapshot of each listener set and re-checks membership per listener: a
listener removed _during_ an event — by its own unsubscribe, by `off(type, fn)`, or
wholesale by `off(type)`/`off()` — is never visited for that event, while a listener added
mid-delivery only hears later ones. A pending `once` listener is cancellable the same way:
`off(type, fn)` (or `off(fn)`) finds it through its `.listener` tag, exactly like Node's
`EventEmitter`.

Legacy code that used the original `on(listener)` keeps working: that form _is_ the
wildcard now, so such listeners additionally see `hit`/`miss`/`evict`/`expire`.

### Subscriptions

`subscribe` is the value-oriented front end of [Events](#events): instead of an event
union you hand it a key, a list of keys or a tag, and it calls you back with the **current
value**. Every call returns its own stop function, and nothing is registered until the
first one:

```ts
const stop = cache.subscribe('user:42', (user, change) => {
  console.log(change.type, user); // 'set' → the new value, 'delete' → undefined
});

const stopMany = cache.subscribeMany(['a', 'b'], (key, value, change) => {
  console.log(key, value, change.type);
});

const stopTag = cache.subscribeTag('user', ({ tag, keys, change }) => {
  console.log(tag, keys, change.type); // 'user', ['user:42'], 'invalidate'
});

stop();
stopMany();
stopTag(); // idempotent — also safe from inside a listener
```

`value` is what the cache holds _now_: the new value after `set`, the unchanged one after
`touch`, and `undefined` after `delete`, `evict`, `expire`, `invalidate`, `prune` or
`clear` — for `evict`/`expire` the dropped reference is still on `change.value`. The second
argument is the mutation itself, so a listener can tell a renewal from a replacement
without a second lookup.

`hit`/`miss` are not part of a subscription at all: a lookup never wakes one. That is the
point of the split — the event union stays complete for tooling and persistence, while a
subscription only ever fires for something that changed.

Tag subscriptions are the part the raw events cannot express on their own. Most removals
carry no tags (`invalidate` now includes them, additively, in 0.5.0), so the layer keeps a
per-tag mirror of the live keys carrying it and
attributes `delete`, `evict`, `expire`, `invalidate`, `prune` and `clear` to the tags they
actually hit — including entries dropped by a capacity sweep or by a TTL that ran out.

Delivery follows the event system exactly: synchronous, a throwing subscriber logged with
`console.error` and skipped (the mutation stands, the others run), a snapshot re-checked
before every call so one that stops mid-notification is never visited, and `{ once: true }`
fires once then unsubscribes itself. `cache.off()` clears _event_ listeners only — live
subscriptions re-bind their own immediately — while releasing the last subscription
detaches the layer completely.

Everything is opt-in. With no subscription the layer does not exist: `get`/`set` are
untouched and the hot path is exactly what it was. The first call attaches eight typed
listeners and snapshots the live keys; from then on a write crosses the boundary once more
to re-read that key's tags (and only while a tag subscription is live) and reads back a
value only for keys somebody subscribed to. Like an `evict`/`expire` listener, a
subscription switches the core's drop log on, so evictions really are reported — the last
stop function switches it back off.

### Indexed queries

`keys()` and `entries()` walk every live entry. For a bounded read, opt in to indexes at
creation time and use `query()`:

```ts
const cache = await createCache({ capacity: 10_000, indexes: true });
cache.set('user:1', { name: 'Ada' }, { ttlMs: 60_000, tags: ['user'] });

const page = cache.query({ prefix: 'user:', tags: { all: ['user'] }, limit: 20 });
// { items: [{ key, ttlMs, tags }, …], nextCursor: 'user:1' | null }

const next = cache.query({ prefix: 'user:', limit: 20, cursor: page.nextCursor! });
```

`query()` is **metadata-only by default**. `ttlRange: { min?, max? }` filters on remaining
TTL (not the write stamp); `keys: [...]` is an allow-list; `queryKeys()` returns just keys
and `count()` counts matches. `limit` is required. Cursors are opaque last-key anchors in
ascending key order: they survive deletion of the anchor key, and dropping the cursor
restarts at page one. Without `indexes: true`, `query()` throws a setup error — an explicit
`fullScan: true` is the only O(n) path. It accepts `cursor` (one O(n) pass per page) and an
optional `where` post-filter, but rejects `prefix`/`tags`/`ttlRange`/`keys`: a full scan
would silently ignore them.

`includeValues: true` returns the cache's **live by-reference values** and is legal only
with both `maxEntries` and `maxValueBytes` caps. It is meant for code that needs the actual
objects, not for display — UI consumers should read the metadata and summarize values
themselves, as devtools does. Indexes are off by default: an opted-out cache allocates no
extra structures and its write path is unchanged.

### API at a glance

`createCache(options)` accepts `capacity`, `persistence` and one wasm source —
`wasmUrl`, `module` or `instantiate` (see [Setup](#1-create-the-cache) and
[Loading the wasm](#loading-the-wasm)); everything else below
is a method on the returned cache. Reads that record nothing are marked ⊘ — no hit, no
miss, no eviction state, no event.

|             | Method                                                                  | Returns / does                                                                                                                                                         |
| ----------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Read**    | `get(key)`                                                              | value or `undefined` — counts a hit or a miss                                                                                                                          |
|             | `getMany(keys)`                                                         | one entry per key, same accounting as `get`                                                                                                                            |
|             | `peek(key)` ⊘                                                           | value or `undefined`, invisible to stats and eviction                                                                                                                  |
|             | `has(key)` / `hasMany(keys)` ⊘                                          | presence of live (unexpired) entries                                                                                                                                   |
|             | `entry(key)` / `entries()` ⊘                                            | `{ key, value, ttlMs, tags }` snapshots                                                                                                                                |
|             | `keys()` ⊘                                                              | every live key                                                                                                                                                         |
|             | `ttl(key)` ⊘                                                            | ms left, or `undefined` for _never expires_ or _not here_                                                                                                              |
|             | `size()` / `capacity()` ⊘                                               | live entries / the normalised bound                                                                                                                                    |
|             | `stats()` ⊘                                                             | `{ hits, misses, evictions, expirations, invalidations, size, capacity, hitRate }`                                                                                     |
|             | `keysWithTag(tag)` / `tagsOf(key)` / `hasTag(key, tag)` ⊘               | tag index reads                                                                                                                                                        |
|             | `query(filter)` ⊘ / `queryKeys(filter)` ⊘ / `count(filter?)` ⊘          | bounded indexed reads (require `createCache({ indexes: true })`) — see [Indexed queries](#indexed-queries)                                                             |
| **Write**   | `set(key, value, { ttlMs, tags })`                                      | stores (insert or replace)                                                                                                                                             |
|             | `setMany(entries)`                                                      | batched `set`                                                                                                                                                          |
|             | `touch(key, { ttlMs })`                                                 | marks used; renews the deadline when `ttlMs` is given                                                                                                                  |
|             | `delete(key)` / `deleteMany(keys)`                                      | `true` when the key was present                                                                                                                                        |
|             | `invalidateTags(...tags)`                                               | the keys removed                                                                                                                                                       |
|             | `prune()`                                                               | the expired keys reclaimed                                                                                                                                             |
|             | `clear()`                                                               | empties the cache                                                                                                                                                      |
|             | `resetStats()`                                                          | zeroes the counters, entries untouched                                                                                                                                 |
| **Observe** | `on(type, listener)` / `on(listener)`                                   | subscribe (typed / wildcard); returns unsubscribe                                                                                                                      |
|             | `once(…)`                                                               | the same, listener removed as it fires                                                                                                                                 |
|             | `off()` / `off(type)` / `off(type, listener)` / `off(listener)`         | removes listeners without the handle                                                                                                                                   |
|             | `subscribe(key, fn)` / `subscribeMany(keys, fn)`                        | current value per changed key; returns stop                                                                                                                            |
|             | `subscribeTag(tag, fn)`                                                 | `{ tag, keys, change }` per tag hit; returns stop                                                                                                                      |
| **Persist** | `flush()`                                                               | awaits the pending write-through queue                                                                                                                                 |
|             | `dispose()`                                                             | flushes, frees the wasm memory, drops every listener                                                                                                                   |
|             | `persistence.flush()` / `persistence.clear()` / `persistence.hydrate()` | control API — write now / empty storage only / reload storage into memory                                                                                              |
|             | `persistence.stats()`                                                   | `{ enabled, namespace, generation, pending, hydrates, restored, skipped, flushes, recordsWritten, aborted, rotations, errors, lastError, lastFlushAt, lastHydrateAt }` |
|             | `persistence.rotate(generation)`                                        | switches the session bucket, dropping queued and in-flight writes (see [Accounts](#accounts-and-logoutlogin))                                                          |
|             | `persistence.enabled` / `persistence.generation`                        | whether storage is attached / the current session token                                                                                                                |

Values travel **by reference** in and out of every read and write — see
[Values](#values) before mutating one.

## Persistence

Persistence is optional and off by default.

```ts
const cache = await createCache({
  persistence: {
    namespace: 'app', // isolates this cache from others in the database
    debounceMs: 250, // coalesce writes for 250 ms before hitting storage
    maxEntries: 2000, // cap on records written by a single flush
    restoreExpired: false, // never resurrect records that expired while the tab was away
    writeMode: 'debounce', // or 'immediate' — flush on the next task
    onError: (err) => report(err), // failures nobody awaited
    onActivity: (a) => debug(a), // hydrate/flush/rotate lifecycle
  },
});
```

The built-in adapter stores records in IndexedDB as
`{ id, ns, key, value, tags, ttlMs, storedAt, v }`, keyed by
`namespace\0generation\0key`, so two caches in the same database — and two sessions in
the same cache — never collide. Writes are debounced (`debounceMs`), coalesced per key
(three writes to one key inside the window produce one row with the final value), flushed
on `pagehide` and `visibilitychange`, and absolute expiry is reconstructed from
`storedAt` at hydration.

| Option           | Default         | What it does                                                                                                           |
| ---------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `namespace`      | `'default'`     | Key prefix isolating this cache in the store. No `\0`.                                                                 |
| `generation`     | `''`            | Session bucket (see [Accounts](#accounts-and-logoutlogin)); change it via `cache.persistence.rotate()`, not by hand.   |
| `debounceMs`     | `400`           | How long a write waits for more writes before reaching storage. Finite, `>= 0`.                                        |
| `maxEntries`     | `2000`          | Records one flush writes at most (newest dirty keys win). Integer `>= 1`.                                              |
| `restoreExpired` | `false`         | Restore records that expired while away — with their original TTL window restarted from now, never the dead remainder. |
| `writeMode`      | `'debounce'`    | `'debounce'` waits `debounceMs`; `'immediate'` flushes on the next task while still coalescing the current one.        |
| `onError`        | `console.error` | Receives failures **nobody awaited** (timer, pagehide, startup degrade). Awaited calls still reject.                   |
| `onActivity`     | —               | Hydrate/flush start·finish, aborts, rotations, errors — see `PersistenceActivity`.                                     |
| `tiered`         | `false`         | Opt in to [tiered offline storage](#tiered-offline-storage): storage is the source of truth, memory is a working set.  |
| `maxBytes`       | —               | Tiered only: approximate byte budget for values kept in memory. `sizeHint` supplies the size of opaque values.         |
| `maxDiskBytes`   | —               | Tiered only: budget for stored rows; after each flush expired rows go, then the oldest, until it fits.                 |

The legacy spellings `flushDelayMs` and `maxRecords` still work as aliases of
`debounceMs`/`maxEntries`; passing both spellings with different values throws.

Every option is validated when persistence is attached: a non-finite or negative
`debounceMs`, an `maxEntries` below `1`, an unknown `writeMode` or a `\0` in the
namespace/generation throws a `RangeError`/`TypeError` from `createCache()` rather than
misbehaving later (`maxEntries: 0` would persist _everything_ — `slice(-0)` is the whole
array, not the empty one).

### The control API: `cache.persistence`

```ts
await cache.persistence.flush(); // write pending changes now (same as cache.flush())
await cache.persistence.clear(); // empty this namespace in storage + drop queued writes — memory untouched
await cache.persistence.hydrate(); // reload storage into memory (merge, not replace)
cache.persistence.stats(); // { enabled, namespace, generation, pending, hydrates, restored,
//   metadata (tiered rows indexed), skipped, flushes, recordsWritten, aborted,
//   rotations, errors, lastError, lastFlushAt, lastHydrateAt }
await cache.persistence.rotate('user-42'); // switch session generation — see below
await cache.persistence.estimate(); // navigator.storage.estimate() — { usage, quota } | null, never rejects
await cache.persistence.persist(); // ask the browser to protect the origin: true | false | null
cache.persistence.enabled; // false when persistence was never attached
cache.persistence.generation; // the current session token ('' when unused)
```

Every method is safe to call on a cache created **without** persistence: they resolve as
no-ops and `stats()` reports `enabled: false`, so application code never has to branch.

`hydrate()` merges — memory-only entries survive — which makes it usable as a
"storage caught up, pull it in" call. A failure rejects _that_ promise (you asked for the
read) while leaving persistence attached and healthy; core reads and writes are never
affected.

### Accounts and logout/login

Fold the account into a **generation** and rotate it on every login/logout:

```ts
// login
await cache.persistence.rotate(`user:${userId}`); // previous session's queued + in-flight writes are dropped
// (optionally) await cache.persistence.hydrate();  // pull the new account's rows in

// logout
await cache.persistence.rotate(''); // back to the anonymous bucket
cache.clear(); // memory is the caller's to drop
```

Rotation is stronger than clearing memory:

- Every write **queued** by the previous session is discarded — it never reaches storage.
- Every flush or hydrate still **in flight** fails its next epoch check and drops the work
  it claimed, so a slow write cannot repopulate the next session's rows (counted in
  `stats().aborted`, never as an error).
- The adapter snapshots its bucket per operation, so a write that started before
  `rotate()` lands in the _previous_ generation's rows — invisible to the new one.
- Rows already stored are preserved: log back in as that account and they are there.
  Call `clear()` first if you want them wiped instead.

### Schema versioning

Rows carry a schema stamp (`v`); unversioned rows written by older releases are adopted in
place on first load. Schema **v2** (0.5.0-beta.2) stores metadata and payloads in two object stores: the
`entries` row carries `tags`, `expiresAt` and an approximate `size`, while the value lives
in a companion `values` store under the same composite key. The versionchange transaction
adds the `tags` (multiEntry) and `expiresAt` indexes and relocates v1/v0 payloads before it
commits, so the new indexes see pre-existing rows too. If storage holds rows from a
**newer** schema (a downgrade), the
namespace is reset with a console warning rather than misreading them — safe, loud, and
never a crash. Individual corrupt rows (missing key, bad tags, bad TTL) cost exactly
themselves: the rest of the hydrate proceeds, with a single warning for the run.

Failures are contained at both ends. An adapter that cannot open at all (private mode,
enterprise policy) degrades to memory-only with a console warning rather than breaking
the app. A flush that fails _later_ — a quota error, a transient IndexedDB problem — is
reported (`onError` when nobody awaited it) and, crucially, every record it had claimed
is put straight back on the queue, so the next flush retries them instead of losing them.
The one exception is a record that fails _on its own_ — an unserializable value, an
adapter that rejects one specific row: it earns one strike per failed pass, and after
three consecutive failures it is dropped from the queue with a console warning (the entry
stays in memory) so one poison record cannot block every later flush. Any successful pass
clears the strikes, so a temporary quota pinch never loses data. An awaited `flush()`,
`clear()`, `hydrate()` or `rotate()` surfaces the storage error to you by rejecting.

Any storage can be plugged in:

```ts
interface CachePersistence {
  load(): Promise<PersistedRecord[]>;
  save(records: PersistedRecord[]): Promise<void>;
  remove(keys: string[]): Promise<void>;
  clear(): Promise<void>;
  keys?(): Promise<string[]>; // reconciliation — see below
  scan?(filter: ScanFilter, opts: { limit; cursor? }): Promise<ScanPage>; // paged metadata — see below
  write?(ops: { clear?; save; remove }): Promise<void>; // one batch, one transaction — see below
  rotate?(generation: string): void | Promise<void>; // adopt a session bucket
  close?(): Promise<void>;
}
```

`keys()` — the optional method that keeps storage honest — exists because the wasm core
drops entries on its own: a capacity eviction or a lapsed TTL never queues a delete for
persistence (the `evict`/`expire` events reach _subscribers_, not the flush bookkeeping),
so without a way to list what storage still holds, those rows would outlive every flush,
re-hydrate at the next startup and eat quota until persistence dies. Implementing it is
recommended; adapters that skip it keep working exactly as before.

`write()` is the batching hook: when present, the cache hands the whole flush (`clear` +
upserts + deletes) over in one call instead of up to three, so an adapter can commit them
in a single transaction. The built-in IndexedDB adapter does exactly that — a
`clear()`-then-`set()` flush costs one transaction, not two serialised ones. Adapters
without it keep the `clear`/`save`/`remove` sequence.

`rotate(generation)` tells the adapter to switch buckets. Implementations must guarantee
that an operation already in flight keeps writing to the **previous** bucket (the
built-in adapter snapshots its effective key prefix per operation). Adapters without it
still get the cache-level isolation above, but their rows are not namespaced by
generation.

`scan()` is the optional paged read (built-in adapter only for now): it answers
`prefix`/`tags`/`ttlRange` filters with index cursors and returns metadata rows only —
never a value blob. `cache.persistence.scan` is a getter that is `undefined` when the
adapter has no `scan`, so devtools can page a large cache and still fall back cleanly on a
custom adapter. See the [Devtools guide](docs/guides/devtools.md) for the panel's paging
behaviour.

### Multiple tabs

Tabs share one IndexedDB namespace but — by default — nothing else: each holds its own wasm
instance, hydrated once at startup. Cross-tab coordination is **opt-in**:

```ts
const cache = await createCache({
  capacity: 1000,
  persistence: { namespace: 'app' },
  multiTab: { enabled: true, strategy: 'value' },
});
```

One `BroadcastChannel` per `namespace\0generation` carries `set`, `delete`, `clear`,
tag-invalidation and rotation messages, plus a `hello`/`state` handshake on focus so a tab
that was asleep can catch up. Writes are ordered by a hybrid logical clock plus per-client
sequence and a deterministic `clientId` tiebreaker; each key remembers the version of its
last write, so a late message from a hidden tab **never** overwrites a newer value. That
directly fixes the old "hidden tab flushes a stale value" failure. JSON-like values are
structured-cloned by the channel; a non-cloneable value falls back to an invalidate
tombstone. Use `strategy: 'invalidate'` when the app refetches on focus instead of sharing
values. Remote changes fire `remote-set` / `remote-delete` / `remote-clear` /
`remote-invalidate` / `remote-rotate` events, are never re-broadcast (no echo storms), and
IndexedDB flushes are serialised across tabs with a Web Lock where available.

With the option omitted, behavior is byte-for-byte the old last-writer-wins model — no
channel is opened and the hot path is untouched.

### Tiered offline storage

The default hydrates **every** stored value into memory at startup: fine for a cache of
thousands, wrong for a dataset of millions. Tiered mode (`0.5.0-beta.4`, opt-in) flips the
relationship — IndexedDB is the source of truth and memory is a bounded working set:

```ts
const cache = await createCache({
  capacity: 1000,
  persistence: {
    namespace: 'app',
    tiered: true, // storage is authoritative, memory holds a working set
    maxBytes: 32 * 1024 * 1024, // byte budget for values resident in memory
    maxDiskBytes: 256 * 1024 * 1024, // byte budget for stored rows (reclaimed after flushes)
  },
});
```

- **Metadata-only hydrate** — startup walks the rows' metadata and never clones a value;
  `stats()` counts those rows as `metadata`, not `restored`. Read paths stay explicit:
  `get()`/`query()` remain synchronous and memory-only (a miss after a cold start is
  normal), while `getAsync()`/`queryAsync()` load from storage on demand. `query()` warns in
  tiered mode that a bounded working set can report partial results while disk holds more.
- **No data loss under eviction** — SIEVE still governs memory, and a dirty value is
  buffered for the flush before it can be evicted, so a dataset far larger than `capacity`
  survives. Opaque values need an explicit `sizeHint`: JS object sizes are not observable,
  and the limitation is documented rather than guessed at.
- **Invalidation reaches storage** — `invalidateTags()` and `prune()` sweep stored rows
  too (metadata-only), and async reads refuse a tag until its sweep lands. Deletes of
  non-resident keys remove their rows and tombstone them to peer tabs.
- **Quota & reclamation** — `persistence.estimate()` / `persistence.persist()` wrap
  `navigator.storage.estimate()`/`persist()` (resolving `null` where unsupported, never
  rejecting). A flush that hits `QuotaExceededError` first reclaims — expired rows, then
  the oldest — and retries; only a genuinely unrecoverable quota degrades to memory-only.
  With `maxDiskBytes` set, storage is walked back inside the budget after flushes the same
  way.
- **Cross-tab** — tiered mode defaults the sync strategy to `'invalidate'`: tabs exchange
  tombstones and versions, never a value payload, so a shared namespace stays the single
  source of truth.

**Scale target.** Tiered mode is designed for ~1 million rows / hundreds of megabytes —
metadata walks are paged (500 rows at a time) and values are read one at a time, so cost
follows the page, not the dataset. Multi-gigabyte datasets are out of scope for 0.5.0 and
tracked for 0.7.0. Measured numbers (flush/hydrate/scan at 1k–100k records) are published in
[the benchmark results](docs/benchmarks/RESULTS.md#050-beta4-real-indexeddb-tiered-offline-storage).

## Devtools

`@blaze-cache/devtools` attaches to a cache without changing application code. It is inert
until you call `attach()`: import registers no listeners, snapshots or timers. As of
0.5.0-beta.3 the devtools surface is frozen (fixes only through 0.5.x).

```ts
import { createCache } from '@blaze-cache/core';
import { attach, onEvent } from '@blaze-cache/devtools';

const cache = await createCache({ indexes: true });
const devtools = attach(cache, { label: 'HTTP cache' });

devtools.snapshot(); // versioned stats + bounded, summarized entries
await devtools.snapshotAsync(); // idle-sliced build; returns null if aborted
devtools.events(); // recent events (ring buffer, default 500)
const off = onEvent((event) => console.log(event.type, event.key));

off();
devtools.detach(); // restores the core's drop-log state exactly
```

Snapshots use the [indexed query API](#indexed-queries) for bounded reads, cap entries and
payload bytes, and mark truncation explicitly. Values go through a cycle-safe summarizer:
`BlazeRecord` envelopes show `kind`/`v` instead of expanding their payload, and keys
matching the frozen redaction patterns (`authorization`, `token`, `cookie`, …) show as
`[redacted]`. `@blaze-cache/core/shared` exposes those patterns and the envelope guard so
server snapshots and framework bindings can apply the same rules.

Actions (`handle.actions()`) run through the cache's own mutation methods — `set`, `delete`,
`clear`, `invalidateTags`, `prune`, `touch`, `resetStats`, `flush`, `hydrate`, `rotate` — so
multi-tab sync broadcasts a panel edit exactly like a local one. Reads use `peek` semantics
(a panel must not move the hit rate it displays) and `summary()` hands the UI a redacted
`ValueSummary` instead of a live value.

### In-app panel

```tsx
import { DevtoolsPanel } from '@blaze-cache/devtools-react';

// Dev-only by default: renders nothing in an import.meta.env.PROD build.
<DevtoolsPanel cache={cache} defaultOpen={false} />;

// Cross-tab aggregation (open only while the panel is open):
<DevtoolsPanel cache={cache} crossTab={{ namespace: 'my-app', maxTabs: 8 }} />;
```

The panel has an overview (hits/misses/hit rate, size/capacity, evictions/expirations,
pending flushes/errors), a paged entry table with a value inspector, a filterable live
event feed and a persistence tab. `Ctrl/Cmd+Shift+K` toggles it; `Clear`, `Prune` and
`Rotate` confirm first. With `crossTab`, it also shows remote tabs, bounded `tab-state`
summaries and can target mutations at a selected tab (`maxTabs` default 8, overflow counted
not queued). An adapter implementing `CachePersistence.scan()` lets the entry table page
metadata straight from IndexedDB without cloning stored values — see the
[Devtools guide](docs/guides/devtools.md) and the
[package README](packages/devtools-react/README.md). All seven examples wire the panel
behind `VITE_DEVTOOLS=true` / `--mode devtools`; `pnpm dev:devtools` opens the core one.

Detached devtools cost is at baseline; an attached open panel costs ~1.9 µs per cache event
(reads emit `hit`/`miss` too), measured opt-in — see
[`docs/benchmarks/RESULTS.md`](docs/benchmarks/RESULTS.md).

### Headless hook

```tsx
import { useDevtools } from '@blaze-cache/devtools-react';

const { caches, selected, snapshot, events, actions, rows, tabs, targetTab, loadMore } =
  useDevtools({ caches: [cache], crossTab: { namespace: 'my-app' } });
```

The hook is a thin `useSyncExternalStore` binding over `DevtoolsStore`; both are exported,
so an app can build its own UI without importing the panel. With `enabled: false` it
attaches nothing — no listeners, snapshots or timers.

## axios

```ts
import { installBlazeCache } from '@blaze-cache/axios';

installBlazeCache(api, { cache, ttlMs: 30_000 });

const response = await api.get('/users/42');
response.fromBlazeCache; // true on a hit
response.headers['x-blaze-cache']; // 'HIT' | 'MISS'
```

Behaviour worth knowing:

- The adapter stores the **raw** response body, so axios runs `transformResponse` on a
  hit exactly as it would on a network response — a hit is indistinguishable from a miss.
- `Cache-Control` is honoured on both sides: `max-age` overrides `ttlMs` **minus the
  response's `Age`** (a `max-age=60, Age: 50` response has ten seconds left, not sixty);
  `no-store` (on the request or the response) bypasses the cache entirely, and `no-cache`
  — the per-field `no-cache="set-cookie"` spelling included — plus `max-age=0` on the
  request skip the read. Malformed directives are ignored rather than guessed at: an
  empty `max-age=` reads as _no directive_, not as zero (that would send every response
  back to the network), and a duplicated directive keeps its first value (RFC 9111 §5.2.3).
- `responseType: 'stream'` is never stored: `response.data` is a live Node stream the
  caller is about to consume, so there is nothing complete to replay to the next caller.
  The `x-blaze-cache` marker is stripped from the stored headers as well — it describes
  _this_ exchange, not the stored representation.
- Params containers `JSON.stringify` cannot see into — `URLSearchParams`, `FormData`,
  `Map` — are keyed by their actual contents instead of the `'{}'` they stringify to, so
  two requests differing only in those params no longer collide. Order is preserved for
  `URLSearchParams` (axios sends it verbatim) and ignored for `FormData` parts and `Map`
  keys.
- A request body folds into the key as well: an opted-in `POST` with two different
  payloads occupies two entries instead of replaying one response for the other. A body
  the key cannot read (raw bytes, a stream) leaves the request uncached rather than
  guessed at — the same "unknown ⇒ do not store" rule `Vary` follows — unless a `key`
  callback describes it.
- Freshness is enforced by the adapter, not trusted from the store: every record carries
  the deadline it was written with, so a store that never expires anything (a plain `Map`
  shim qualifies) still cannot replay a stale entry.
- The key is built from the URL axios will actually request — an absolute `url` ignores
  `baseURL`, and slashes are collapsed exactly as axios' own `buildFullPath` does — so one
  endpoint occupies one entry instead of several spellings of it.
- `Authorization` participates in the default key (hashed, never stored verbatim), so a
  personalized response is never served to a different user. Configure with `varyHeaders`.
  A response's own `Vary` is checked too: `Vary: *` is never stored, and one varying on a
  header outside `varyHeaders` is left uncached rather than risk replaying the wrong
  variant — add the server's headers there to opt those responses in.
- A cached response is replayed through the _current_ request's `validateStatus`, so a
  stored `404` rejects just like a live one — with the same `error.code` the network path
  would produce: `4xx` is `ERR_BAD_REQUEST`, while a sub-400 that failed a custom
  `validateStatus` (and any `5xx`) is `ERR_BAD_RESPONSE`, exactly axios' own `settle`
  partition.
- Only responses that pass `validateStatus` are candidates for storage; the default
  stores `GET` requests answering `2xx`.
- A cache that throws costs one extra request, never a failed response: reads and writes
  are guarded, and the failure is reported once on the console.
- `installBlazeCache` captures the instance's existing adapter _before_ replacing it,
  which is what guarantees the wrapper can never call itself.

## fetch

```ts
import { createBlazeFetch } from '@blaze-cache/fetch';

const cachedFetch = createBlazeFetch(cache, { ttlMs: 30_000 });

const response = await cachedFetch('/api/users/42');
response.headers.get('x-blaze-cache'); // 'HIT' | 'MISS' | 'STALE'
response.fromBlazeCache; // true on a HIT / STALE
await response.json();
```

`createBlazeFetch` returns a `typeof fetch`, so it drops in wherever the global was
expected — a `fetch` field, an SDK that takes a custom fetcher, or `globalThis.fetch`
itself:

```ts
const api = {
  get: (path: string) => createBlazeFetch(cache)('/api' + path).then((r) => r.json()),
};
```

Behaviour worth knowing:

- Only `GET` is cached by default (`methods` adds `'HEAD'`), and only `2xx` responses are
  stored unless `shouldCache` says otherwise.
- `Cache-Control` is honoured on both sides: `max-age`, minus the response's `Age`,
  overrides `ttlMs`; `no-store` bypasses the read _and_ the write; `cache: 'no-cache'`,
  `forceRefresh` and `max-age=0` on the request skip the read and rewrite the entry; a
  response `no-cache` — per-field spelling included — is never stored; and
  `must-revalidate`/`proxy-revalidate` closes the stale window entirely, however short.
  Malformed directives are ignored rather than guessed at: an empty `max-age=` reads as
  _no directive_, not as zero, and a duplicated directive keeps its first value
  (RFC 9111 §5.2.3).
- Identical concurrent requests **coalesce**: one caller leads, and the rest wait for its
  write to settle and replay the record it stored, so a burst of the same `GET` opens one
  connection instead of N. Only cacheable requests lead (a `POST` is never folded into
  another), callers that explicitly demanded the network are never joined, and a leader
  that fails simply opens the gate over an empty cache so its joiners fetch in turn. A
  joiner waits on the leader's write but still honours **its own** caller's signal:
  unmount or cancel and it rejects immediately instead of hanging until the leader's
  network call settles.
- A cache-layer failure never fails a response the network delivered: a throwing
  `cache.get`, `cache.set` or `shouldCache` callback costs at most one console warning,
  after which the wrapper keeps working uncached.
- `staleWhileRevalidate` serves the stale body immediately and refetches in the background.
  Those responses are marked **`STALE`** rather than `HIT` — the one marker value beyond
  `HIT | MISS`, so a stale paint stays visible in the network tab. The background refresh
  runs on the wrapper's own fresh signal: a caller that merely _noticed_ the staleness
  aborting right after being served (an unmount, a route change) cannot kill it — with a
  `Request` input the wrapper overrides the `Request`'s own signal explicitly, so the entry
  is never left stale forever because the noticing caller went away.
- `Authorization` participates in the default key (hashed, never stored verbatim), so a
  personalized response is never served to a different user. Configure with `varyHeaders`,
  or replace the whole key with `key`.
- A response's own `Vary` is honoured before anything is stored: `Vary: *` is never cached,
  and a response varying on a header you have not listed in `varyHeaders` is deliberately
  left uncached — an unknown variant must never be replayed to the caller it doesn't belong
  to. This is the conservative default; add the server's headers to `varyHeaders` if you
  want those responses cached.
- The `Response` is handed back immediately — the bytes are buffered in the background from
  a teed clone, so a streaming body is never held up waiting for the cache. A hit still
  replays exactly the bytes the network sent — status, headers and `url` included.
- Binary, `Blob` and chunked bodies are handled: the payload is buffered as raw bytes, so a
  hit replays byte-for-byte with `content-type` intact and `blob()` still reports the right
  type and size. Because `fetch` has already decoded the body, `content-encoding` and
  `transfer-encoding` are dropped and `content-length` is corrected to the stored size —
  otherwise a hit would claim the _compressed_ length for decoded bytes.
- `markerHeader` renames `x-blaze-cache` or switches it off (`markerHeader: false`).
- Requests tune the cache per call through `blazeCache`: `blazeCache: false` bypasses the
  read _and_ the write, while `{ enabled, ttlMs, tags, key, varyHeaders, forceRefresh,
invalidateTags }` overrides a single request — a mutation can drop related tags after
  its own response lands (`invalidateCacheTags(cache, ...tags)` does the same from
  outside). Every response also carries `fromBlazeCache` — `false` on a network MISS,
  `true` on a HIT or STALE — alongside the marker header.

Full option reference: [`packages/fetch`](packages/fetch).

## ky

Same shape, one hook instead of a `fetch` wrapper. Pass `blazeKyHook(cache)` into
`ky.extend` — every successful `GET` is stored in the same `Cache` and replayed from it:

```ts
import ky from 'ky';
import { createCache } from '@blaze-cache/core';
import { blazeKyHook, createBlazeKy } from '@blaze-cache/ky';

const cache = await createCache({ capacity: 1000 });

// hook style — any ky you already have
const api = ky.extend({
  baseUrl: 'https://api.example.com/v1',
  headers: { authorization: 'Bearer k' },
  hooks: blazeKyHook(cache, { varyHeaders: ['authorization'], tags: () => ['v1'] }),
});

// helper style — one call, cache options folded into the same options object
const api2 = createBlazeKy(cache, {
  baseUrl: 'https://api.example.com/v1',
  headers: { authorization: 'Bearer k' },
  ttlMs: 30_000,
  tags: () => ['v1'],
  varyHeaders: ['authorization'],
});

await api('users/42'); // MISS — network, stored in the background
await api('users/42'); // HIT  — replayed from cache, x-blaze-cache: HIT
```

What you get:

- Custom keys are `key: (request) => string`; the default is `defaultCacheKey` (method +
  URL + a hash of `varyHeaders` and the request body), exported from `@blaze-cache/ky` —
  call it to look an
  entry up yourself, or supply your own `key`. Tags are
  `tags: (response, request) => readonly string[]` and TTL is
  `ttlMs: number | (response, request) => number`; `markerHeader`, `varyHeaders`,
  `shouldCache` and `cacheControl` behave exactly as in `fetch`.
- Cache hits keep ky semantics: a non-2xx response replayed from cache still throws
  `ky.HTTPError`, because the hook hands ky a real `Response` rather than swallowing it.
- `Cache-Control` parsing is the same code `@blaze-cache/fetch` uses — malformed
  directives (`max-age=` with no value) are ignored rather than read as zero, and a
  duplicated directive keeps its first value (RFC 9111 §5.2.3).
- Both hook shapes are supported at runtime — ky v1 passes four positional arguments,
  ky v2 passes a single state object. The hook detects which, so the same build works
  with `ky@^1.14` and `ky@^2`.
- No stale-while-revalidate here — `stale-while-revalidate` responses are served once and
  then miss. For SWR (with an `STALE` marker) use [`@blaze-cache/fetch`](#fetch).

Full option reference: [`packages/ky`](packages/ky).

## ofetch

Same cache, for [ofetch](https://github.com/unjs/ofetch) / `$fetch` (the HTTP client behind
Nuxt and Nitro). Wrap an existing instance with `blazeOfetch(ofetch, cache)` or create one
from scratch with `createBlazeOfetch(cache, options)` — every successful `GET` is stored in
the same `Cache` and replayed from it:

```ts
import { ofetch } from 'ofetch';
import { createCache } from '@blaze-cache/core';
import { blazeOfetch, createBlazeOfetch } from '@blaze-cache/ofetch';

const cache = await createCache({ capacity: 1000 });

// wrap an existing instance (including ofetch.create() ones)
const api = blazeOfetch(ofetch.create({ baseURL: 'https://api.example.com/v1' }), cache, {
  ttlMs: 30_000,
  tags: () => ['v1'],
});

// helper style — ofetch defaults and cache options in one bag
const api2 = createBlazeOfetch(cache, {
  baseURL: 'https://api.example.com/v1',
  ttlMs: 30_000,
  tags: () => ['v1'],
});

await api('/users/42'); // MISS — network, parsed JSON stored in the background
await api('/users/42'); // HIT  — replayed from cache
await api.raw('/users/42'); // HIT  — FetchResponse with x-blaze-cache: HIT
```

What you get:

- Custom keys are `key: ({ method, url, headers, body, ... }) => string`; the default is
  method + resolved URL (after `baseURL`/`query`) plus a hash of `varyHeaders` and the
  request body, exported as
  `defaultCacheKey`. Tags are `tags: (response, ctx) => readonly string[]` and TTL is
  `ttlMs: number | (response, ctx) => number`; `markerHeader`, `varyHeaders`,
  `shouldCache`, and `cacheControl` behave like the other HTTP adapters.
- `Cache-Control` is honoured on both sides when `cacheControl` is on (the default):
  request `no-store`/`no-cache`/`max-age=0` skip the read (and `no-store` also skips the
  write); response `max-age` overrides `ttlMs`, `Age` is deducted, and `no-store`/`no-cache`
  (including per-field `no-cache="…"`) stop storage. `Vary` is always honoured.
- The wrapped instance keeps ofetch's full API — call it directly for parsed data, `.raw()`
  for the `FetchResponse` (with the `x-blaze-cache` marker), `.native` for the underlying
  fetch, and `.create()` for derived instances (which remain cached, with their options
  applied to _both_ the request and the cache key — an instance's own `baseURL`, which
  ofetch keeps hidden in a closure, is learned from the first response instead). Identity
  defaults that affect the key (`headers`, `query`, `params`) are forwarded automatically by
  `createBlazeOfetch`; pass them as `defaults` when wrapping a pre-configured instance so two
  callers cannot share a personalized entry.
- No stale-while-revalidate here. For SWR (with an `STALE` marker) use
  [`@blaze-cache/fetch`](#fetch).

Full option reference: [`packages/ofetch`](packages/ofetch).

## TanStack Query

```tsx
import { createBlazeQueryClient, useBlazeQuery } from '@blaze-cache/react-query';

const queryClient = createBlazeQueryClient({ cache });

<QueryClientProvider client={queryClient}>…</QueryClientProvider>;

const todos = useBlazeQuery(cache, {
  queryKey: ['todos', userId],
  queryFn: () => api.get('/todos').then((r) => r.data),
});
```

TanStack owns freshness _within_ a session; Blaze Cache owns it _across_ sessions.
`useBlazeQuery` seeds `initialData` **with its original `dataUpdatedAt`**, so the first
paint after a reload is instant while TanStack still considers the data stale and
refetches in the background. Options that already carry `initialData` or
`initialDataUpdatedAt` are left entirely alone — your data, your timestamp. The lookup is
hashed exactly as TanStack hashes it, so a custom `queryKeyHashFn` (per query, in
`setQueryDefaults` or under `defaultOptions.queries`) is honoured on both sides of the
mirror.

The mirror reacts to query events: successful fetches and `setQueryData` are written;
an **explicit** `removeQueries` or `clear` deletes — but only when the value under the key
is a mirror record, so a foreign entry parked at a colliding key on a shared cache
survives the removal; invalidation deliberately keeps the data so stale-while-revalidate
still has something to paint. Ordinary garbage collection
— a query that sat unobserved past `gcTime` — is housekeeping rather than a purge, so the
mirror survives it: that copy is what paints the next session. A refetch rewrites the
record with the _existing_ entry's tags and TTL when it has them: a helper that wrote
`tags: ['todos']` under a short TTL keeps both across refetches instead of being
re-stamped with the sync defaults. Error states stay in TanStack.

### Full API

- `useBlazeQuery(cache, options)` — `useQuery` seeded from the mirror; `useBlazeInfiniteQuery`
  does the same for infinite queries (the whole `InfiniteData`, pages included, seeds back
  as `initialData` — but only when the mirrored value really is `InfiniteData`; a plain
  record under the key is left unseeded and the query fetches normally),
  `useBlazeQueries` does it for parallel queries.
- `useBlazeMutation(cache, options)` — `useMutation` that runs the given
  `invalidate` filters through the two-sided helpers after success.
- `prefetchBlazeQuery(cache, client, options)` — prefetch; seeds from the mirror first,
  mirrors the fetched result.
- `setBlazeQueryData(cache, client, queryKey, data, options?)` — write through to the
  mirror (TanStack first, then Blaze, with the caller's TTL/tags).
- `invalidateBlazeQueries(cache, client, filters)` / `removeBlazeQueries(cache, client, filters)`
  — invalidate (mark stale + purge persisted data) / remove, query-key, tag or predicate
  based, on both caches at once.

  The exhaustive list — including the `seed*` helpers and hashing functions the hooks are
  built on — lives in [`packages/react-query`](packages/react-query).

### Round trip

```ts
// Server: whatever the mirror holds for this session, as a TanStack DehydratedState.
const dehydratedState = dehydrateBlazeQueryClient(cache);

// Client: restore into the synced client, then keep persisting afterwards.
hydrateBlazeQueryClient(cache, queryClient, dehydratedState, { tags: ['ssr', `user:${userId}`] });
```

## Framework bindings

The 0.6.0 line adds direct bindings for the major frameworks: a provider, reactive hooks
or composables, and the imperative verbs — all over the shared subscription multiplexer
in [`@blaze-cache/integration-core`](packages/integration-core). Any number of components,
providers and other frameworks on the same page still hold exactly one wildcard listener
per cache, and the last unmount removes it.

| Package                                        | Framework          | What you get                                                                                                     |
| ---------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| [`@blaze-cache/react`](packages/react)         | React 18/19        | `BlazeProvider`, `useBlazeValue`, `useBlazeQueryState`, `useBlazeAsyncValue`, `useBlazeSet`/`Flush`/`Invalidate` |
| [`@blaze-cache/next`](packages/next)           | Next.js App Router | `BlazeCacheProvider` + `useBlazeHydrated()`, server records restored before first paint, `withBlazeFetch`        |
| [`@blaze-cache/vue`](packages/vue)             | Vue 3.5            | `createBlazePlugin`, `useBlazeValue`, `useBlazeQuery`, `useBlazeTag`                                             |
| [`@blaze-cache/pinia`](packages/pinia)         | Pinia 2/3          | a `blaze` option on a store: write-through to the cache, patched back — never over an edit in progress           |
| [`@blaze-cache/svelte`](packages/svelte)       | Svelte 5           | `blazeStore`, `blazeQueryStore` — runes (`$state.raw`) and classic stores                                        |
| [`@blaze-cache/sveltekit`](packages/sveltekit) | SvelteKit          | `createBlazeKitCache`, `BlazeKitServerCache` — server snapshot, `data` hand-off, client staging                  |
| [`@blaze-cache/solid`](packages/solid)         | Solid 1.9          | `BlazeProvider`, `createBlazeValue`, `createBlazeQuery`, `createBlazeAsyncValue` — client-only by contract       |

**Bindings vs the query adapters — two different jobs:**

| Package                                            | Wraps                      | You reach for it when                                                                              |
| -------------------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------- |
| [`@blaze-cache/react-query`](packages/react-query) | TanStack Query v5          | you already use `useQuery` and want it persisted                                                   |
| [`@blaze-cache/swr`](packages/swr)                 | SWR                        | you already use `useSWR` and want it persisted                                                     |
| **the bindings above**                             | nothing — the cache itself | you want the cache to _be_ your data layer: subscribe by key, page a query, react to invalidations |

`@blaze-cache/react-query` and `@blaze-cache/swr` mirror _those libraries'_ query caches
through Blaze. A binding has no third-party query layer: `cache.set` is the write, the
value hook is the read, and a mutation is what you make of it. If you already run TanStack
Query or SWR, keep them and use their adapter — reach for a binding when the cache itself
is the data layer, or for the store-shaped parts of the app (a Pinia or Svelte store is
exactly that).

Each binding's package README is the reference: install, peer versions, SSR rules and the
per-framework conformance guarantees.

## Sharing one cache

Every integration takes the same `cache` — one instance per app is the intended setup:

```ts
const cache = await createCache({ capacity: 1000, persistence: { namespace: 'app' } });

installBlazeCache(api, { cache }); // @blaze-cache/axios
const fetch = createBlazeFetch(cache); // @blaze-cache/fetch
const api2 = createBlazeKy(cache, { ttlMs: 30_000 }); // @blaze-cache/ky
const queryClient = createBlazeQueryClient({ cache }); // @blaze-cache/react-query
// useBlazeSWR(cache, key, fetcher, { ttlMs, tags })   // @blaze-cache/swr
```

Key formats are disjoint by default — axios/fetch/ky file `get <url>?<fnv1a>`, TanStack
files its own `queryHash`, SWR its own serialization — so entries from different
integrations never overwrite each other. What _is_ shared:

- **Tags are one namespace at the core.** Default tags (`axios`, `fetch`, `ky`,
  `react-query`, `swr`) keep `cache.invalidateTags('<integration>')` scoped to a single
  package, and
  every integration's purge helpers select _their own records_ by shape before they read
  tags — so `invalidateBlazeQueries(cache, client, { tags: ['todos'] })` purges mirror
  records tagged `'todos'` and leaves an axios/SWR entry tagged `'todos'` in place. A
  direct `cache.invalidateTags('todos')` is the one call that spans everything tagged —
  useful when one purge _should_ cover the whole domain.
- **Purge helpers without a filter stay on their own records.**
  `removeBlazeQueries(cache, client)` (and the unfiltered `invalidateBlazeQueries`)
  removes every entry that _looks like_ a react-query record (`dataUpdatedAt`), leaving
  axios/fetch/ky/SWR entries on a shared store untouched. `{ queryKey }` and `{ tags }`
  narrow it further.
- **Every integration shape-checks values it did not write.** axios treats a foreign
  value as a miss — it neither serves nor deletes it; ky likewise (its records carry a
  numeric `freshUntil` and an `ArrayBuffer` body); react-query seeds only records
  carrying its own `dataUpdatedAt` stamp; SWR seeds only its `{ kind: 'swr' }` envelope.
  With default keys collisions cannot happen at all, and with custom keys a foreign
  value reads as a clean miss instead of being shown as data.
- **Capacity, stats, events and the persistence flush are one pool.** Size `capacity` for
  the combined write volume — a busy integration evicts other entries. Reads differ too:
  react-query/SWR render with `peek` (never moving hit rate or eviction), axios/fetch/ky
  read with `get` (counting, as request-driven reads should).

The cross-integration suite in [`packages/integration-tests`](packages/integration-tests)
pins all of the above. It found six conflicts along the way — cross-purging purges,
shape-blind reads and deletes, an unscoped resource tag — each since fixed in its package
and now asserted positively here.

## Loading the wasm

`createCache()` loads the `.wasm` binary exactly once per page, no matter how many caches
you create. The load is explicit and async — there is no synchronous creation path, and
nothing is inlined as base64.

### Default: let the package resolve it

With no source option, the package fetches the binary shipped inside `@blaze-cache/core`,
resolved relative to its own module URL. Bundlers rewrite `new URL('…', import.meta.url)`
into an emitted asset, so **Vite needs no configuration at all** — this is the happy path:

```ts
import { createCache } from '@blaze-cache/core';

const cache = await createCache({ capacity: 1000 });
```

The fetch prefers `WebAssembly.instantiateStreaming` and falls back to
`arrayBuffer()` + `WebAssembly.instantiate` when streaming is unavailable or the server
does not send `Content-Type: application/wasm` (slower, but still correct).

Concurrent `createCache()` calls share one in-flight load: three simultaneous calls cost
one download and one compile, not three.

> **Pre-bundling caveat.** Some bundlers (Vite's dev pre-bundle, webpack's dependency
> handling) rewrite `import.meta.url`, which breaks the relative resolution. If your
> bundler pre-bundles dependencies, either exclude `@blaze-cache/core` from pre-bundling
> (as every example here does) or pass an explicit `wasmUrl` below.

### Explicit URL: `wasmUrl`

Point at the binary wherever it actually lives — a `public/` asset path, a CDN, another
origin, a signed path:

```ts
// the file sits in public/, served at /assets/blaze_cache_wasm_bg.wasm
import { createCache } from '@blaze-cache/core';

const cache = await createCache({
  capacity: 1000,
  wasmUrl: '/assets/blaze_cache_wasm_bg.wasm',
});
```

To ship it there, copy it out of the package once — with Vite:

```ts
// vite.config.ts
import { viteStaticCopy } from 'vite-plugin-static-copy';

export default defineConfig({
  plugins: [
    viteStaticCopy({
      targets: [
        {
          src: 'node_modules/@blaze-cache/core/pkg/blaze_cache_wasm_bg.wasm',
          dest: 'assets',
        },
      ],
    }),
  ],
});
```

…or with webpack, emit it through the standard asset modules:

```ts
// webpack.config.js
module.exports = {
  module: {
    rules: [
      {
        test: /\.wasm$/,
        type: 'asset/resource',
        generator: { filename: 'assets/[name][ext]' },
      },
    ],
  },
};
```

**Next.js** runs `createCache` in the browser only — `wasmUrl` is the supported route:
either serve the binary from `public/` (see above) or let webpack emit it and pass the
resulting public path. Do not import the `.wasm` on the server; Node/SSR is deliberately
out of scope.

**CDN / CSP.** The same option covers an asset on another origin or behind a signed URL.
Under a strict `Content-Security-Policy`, add `script-src-elem`/`worker-src` allowances
for wasm as your policy requires; a `wasm-unsafe-eval` source is the usual grant. The
package never requires a Service Worker.

### Precompiled: `module`

Skip fetch and compile entirely with a `WebAssembly.Module` you already hold — a warm
`WebAssembly.compileStream`, a service worker, a test fixture:

```ts
const module = await WebAssembly.compile(
  await (await fetch('/assets/blaze_cache_wasm_bg.wasm')).arrayBuffer(),
);

const cache = await createCache({ capacity: 1000, module });
```

### Custom loader: `instantiate`

The full escape hatch: a fetch that needs auth headers or retries, bytes already in
memory. Resolve to the **source** the loader should instantiate from — a URL, a `Request`
or `Response`, raw bytes, or a precompiled `Module`:

```ts
const cache = await createCache({
  capacity: 1000,
  instantiate: async () =>
    (
      await fetch('/assets/blaze_cache_wasm_bg.wasm', {
        headers: { authorization: `Bearer ${token}` },
      })
    ).arrayBuffer(),
});
```

The package still does the linking, streaming instantiation and one-time registration —
that part cannot be taken over, because wasm-bindgen's generated glue owns the import
object and must create the instance itself. For the same reason the hook must not resolve
to a `WebAssembly.Instance` or to an object's exports; doing so throws an error that says
why.

### Choosing a source

| Option        | Use it when                                                          |
| ------------- | -------------------------------------------------------------------- |
| _(none)_      | Default — Vite and any bundler that does not pre-bundle dependencies |
| `wasmUrl`     | Public asset path, CDN, Next.js, or pre-bundled dependencies         |
| `module`      | You already hold a compiled `WebAssembly.Module`                     |
| `instantiate` | The fetch itself needs custom logic (auth, retries, in-memory bytes) |

Pass **at most one** — two at once throws a `TypeError` rather than silently picking one.
Failures are explicit: a wrong path reports the HTTP status and the URL, an unreachable
server reports the fetch error (kept on `error.cause`), and corrupt bytes report the
compile failure — each with what to try instead.

### Bundler import table

When you do point at the binary yourself, every bundler's URL import works:

| Bundler   | Import                                                                        |
| --------- | ----------------------------------------------------------------------------- |
| Vite      | `wasmUrl: '/assets/blaze_cache_wasm_bg.wasm'` (after copying it to `public/`) |
| webpack 5 | `new URL('@blaze-cache/core/pkg/blaze_cache_wasm_bg.wasm', import.meta.url)`  |
| Next.js   | `wasmUrl` with a `public/` asset — browser only                               |

Or pass pre-read bytes directly, which is what the Node test suites do (Node cannot
`fetch()` a `file:` URL):

```ts
const wasm = await readFile(new URL('@blaze-cache/core/pkg/blaze_cache_wasm_bg.wasm', ...));
await createCache({ wasm });
```

## Repository layout

```
crates/
  blaze-cache-core/      Rust engine: slab store, SIEVE queue, tags, TTL, stats
  blaze-cache-wasm/      wasm-bindgen bindings
packages/
  core/                  @blaze-cache/core  (wasm loader, persistence, createCache)
  axios/                 @blaze-cache/axios (HTTP adapter)
  fetch/                 @blaze-cache/fetch (drop-in fetch() replacement)
  ky/                    @blaze-cache/ky (ky.extend hook, ky v1 + v2)
  ofetch/                @blaze-cache/ofetch ($fetch wrapper, Cache-Control)
  react-query/           @blaze-cache/react-query (v5 mirror + hook)
  swr/                   @blaze-cache/swr (SWR persist + hook)
  integration-tests/     cross-integration tests: several packages, one shared cache
  <name>/test/           that package's Node test suite
examples/
  core/                  Vite + React cache playground for @blaze-cache/core
  axios/                 Vite + React demo for @blaze-cache/axios
  fetch/                 Vite + React demo for @blaze-cache/fetch
  ky/                    Vite + React demo for @blaze-cache/ky
  ofetch/                Vite + React demo for @blaze-cache/ofetch
  react-query/           Vite + React demo for @blaze-cache/react-query
  swr/                   Vite + React demo for @blaze-cache/swr
benchmarks/
  cache/                 pnpm bench — blaze adapters vs React Query and SWR
.github/
  dependabot.yml         weekly update PRs: npm, cargo, and the pinned action SHAs
  workflows/             rust.yml (fmt, clippy, tests) + js.yml (offline on PR, live nightly)
                         + security.yml (gitleaks, pnpm audit, cargo audit)
```

## Development

```sh
pnpm install          # workspace dependencies
pnpm build            # wasm + all packages (topological)
pnpm build:wasm       # wasm-pack only
pnpm typecheck        # every package, against workspace sources
pnpm test             # cargo test --workspace
pnpm test:js          # build the wasm, then run every package's tests against dist/
pnpm test:live        # all six live suites against real public APIs
pnpm bench            # blaze adapters vs React Query and SWR (~40s)
pnpm lint             # rustfmt + clippy -D warnings + tsc + ESLint + Prettier check
pnpm lint:js          # ESLint over JS/ESM sources (scripts, benchmarks, configs, tests)
pnpm format           # Prettier --write across the workspace
pnpm format:check     # Prettier --check (part of pnpm lint)
pnpm test:wasm        # wasm-pack test --node (the bindings, against the wasm crate)
pnpm dev              # build, then serve the ky example
pnpm dev:core         # build, then serve the @blaze-cache/core playground
pnpm dev:axios        # build, then serve the @blaze-cache/axios example
pnpm dev:fetch        # build, then serve the @blaze-cache/fetch example
pnpm dev:ky           # build, then serve the @blaze-cache/ky example
pnpm dev:ofetch       # build, then serve the @blaze-cache/ofetch example
pnpm dev:react-query  # build, then serve the @blaze-cache/react-query example
pnpm dev:swr          # build, then serve the @blaze-cache/swr example
pnpm clean            # remove build outputs
```

Husky hooks enforce the same gates locally: `commit-msg` runs commitlint (Conventional
Commits plus this repo's `bench:` type), `pre-commit` runs ESLint, the Prettier check, and —
when Rust files are staged — `cargo fmt --check` + clippy. `pre-push` runs the full
`pnpm lint` + host/wasm/JS suites + `pnpm bench:ci` (retried once when a short benchmark sample
is noisy) before any branch is pushed. Hooks are installed automatically by `pnpm install`
(`prepare`).

Every package carries its own suite in `packages/<name>/test/`, run with `node --test`
(`pnpm --filter @blaze-cache/fetch test` for one of them). The suites exercise the
**built** artifacts — the real wasm binary plus `packages/*/dist` — so they fail if
either side drifts, and each marker-header assertion is paired with a look _inside_
the store, so a green run means the payload really landed there.

The network-facing packages additionally ship an opt-in **live** suite that talks to real
public APIs — `api.github.com` (keyless, and well within GitHub's unauthenticated 60
requests/hour; the fetch suite also exercises `raw.githubusercontent.com` and
`jsonplaceholder.typicode.com`). The HTTP integrations (`fetch`, `axios`, `ky`) prove that
_real_ `Cache-Control` and `Vary` headers are parsed and honoured; `swr` and
`react-query` prove their persist/mirror round-trips against a real response body; and
`integration-tests` drives all five, sharing one cache. `core` has no live suite — its
engine never talks to a network:

```sh
pnpm test:live                             # every live suite
pnpm --filter @blaze-cache/fetch test:live # just one of them
```

Every test in those suites is skipped unless `BLAZE_CACHE_LIVE=1` (their `test:live`
scripts set it for you), so `pnpm test:js` always keeps working offline. The same pass
also builds and runs `core`'s own suite — `core` has no live tests, but every dependent
package resolves `@blaze-cache/core` through its built declarations, so `core` goes first.
[`.github/workflows/js.yml`](.github/workflows/js.yml) mirrors that split — the offline
suites gate every push and PR, the live ones run on a nightly cron and on manual
dispatch, so a third-party outage can never fail an unrelated PR.
[`.github/workflows/security.yml`](.github/workflows/security.yml) runs the supply-chain
gates on the same triggers — gitleaks over the full history, `pnpm audit`, and
`cargo audit` — with downloaded binaries pinned by sha256 and third-party actions by
commit SHA; [`.github/dependabot.yml`](.github/dependabot.yml) opens the weekly
update PRs for dependencies and those pins.

## Benchmarks

`pnpm bench` runs [`benchmarks/cache/`](benchmarks/cache), which times `@blaze-cache/core`
over ten workloads: cold fill, a hit, a miss, a 90/10 mixed load, the `full-featured`
headline, plus TTL churn, eviction pressure, tag invalidation at scale and the persistence
flush/hydration pair. The suite measures **blaze against the previous version of itself** —
every row is a blaze configuration (plain, opt-in js-storage, zero-copy bytes, persistence,
tiered), never another library. Before a single timing is taken, every variant in a scenario
must produce _deeply equal_ probe observations, so tiered bookkeeping is provably doing the
same work as plain blaze rather than a similar-looking one. `pnpm bench:browser` runs the
same suites in headless Chrome through [`benchmarks/browser/`](benchmarks/browser), so the
numbers cross the Wasm boundary in the actual deployment target.

Cross-version claims come only from running the same suite on two trees back to back — the
previous release built in a temporary worktree, measured alternately with the current tree
on the same machine. The current published A/B is **`0.5.0-rc.1` vs `0.4.0`**: every blaze
scenario moved between −0.9% and +7.1% in Node and −0.5% and +3.8% in the browser, inside
the run-to-run drift of untouched control rows — no measurable hot-path cost from 0.5.0's
features (headline `full-featured`: 169.5 → 175.3 ns/op Node, 191.5 → 190.4 ns/op browser).

The published results, methodology, hardware, raw JSON and caveats are in
[`docs/benchmarks/RESULTS.md`](docs/benchmarks/RESULTS.md). The payload matrix
(≤64 B → 1 MB, as structured-cloneable objects **and** `Uint8Array`) is the other important
result: payload size barely moves a hot read or a full-featured operation, because values
are held **by reference** and are never serialised on the hot path. The residual cost is
the JS→Wasm boundary crossing itself — Stage 2 of the 0.4.0 roadmap put that cost to the test
and neither opt-in mode beat the default on these workloads, so by-reference values remain
the default. Numbers move with the machine — read the results page before quoting any figure.

## Community

Participation in this project is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
Please read it before opening issues or pull requests.
