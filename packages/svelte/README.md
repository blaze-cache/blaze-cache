<p align="center">
  <img src="https://raw.githubusercontent.com/blaze-cache/blaze-cache/main/docs/assets/blaze-cache-logo.png" alt="Blaze Cache logo" width="150">
</p>

<h1 align="center">@blaze-cache/svelte</h1>

Svelte bindings for Blaze Cache — a context hand-off, `readable` stores over the shared
subscription multiplexer from `@blaze-cache/integration-core`, and a Svelte 5 runes path.
Any number of components and other frameworks on the same page still hold exactly one
wildcard listener per cache, and the last component to unmount removes it.

## What this is (and is not)

This package is the cache itself, exposed through Svelte's reactivity — there is no
third-party query layer in between:

| Package                                                                              | Wraps               | You reach for it when                                                      |
| ------------------------------------------------------------------------------------ | ------------------- | -------------------------------------------------------------------------- |
| [`@blaze-cache/react-query`](https://www.npmjs.com/package/@blaze-cache/react-query) | TanStack Query v5   | you already use `useQuery` and want it persisted (React)                   |
| [`@blaze-cache/swr`](https://www.npmjs.com/package/@blaze-cache/swr)                 | SWR                 | you already use `useSWR` and want it persisted (React)                     |
| **`@blaze-cache/svelte`**                                                            | nothing — the cache | you want the cache to _be_ your data layer: subscribe by key, page a query |

`cache.set` is the write, `blazeStore(key)` is the read, and a mutation is what you make
of it. If you already run TanStack Query on Svelte, keep it — this package is for apps
that read and write the cache directly.

## Install

```sh
npm install @blaze-cache/svelte   # svelte ^4.2 || ^5 and @blaze-cache/integration-core are peer dependencies
```

`@beta` is npm's dist-tag for prereleases; append it to install a prerelease instead of
this stable release.

- **ESM only**, `sideEffects: false`.
- No wasm, no IndexedDB, no DOM at module scope: importing this package is SSR-safe, and
  nothing here ever creates a cache — it arrives ready-made through the context.
- Every subscription lives exactly as long as its component: unmounting is the cleanup,
  and the shared wildcard listener goes when the last one does.

## Quick start

```ts
// main.ts (browser entry) — or hooks.client.ts in SvelteKit
import { createCache } from '@blaze-cache/core';

export const cache = await createCache({ wasm, persistence: false });
```

```svelte
<!-- src/routes/+layout.svelte -->
<script>
  import { setBlazeContext, blazeStore, blazeQueryStore } from '@blaze-cache/svelte';
  import { cache } from '$lib/blaze.js';

  setBlazeContext(cache); // once, at the root — everything beneath reads through it

  const me = blazeStore('user:me');
  const open = blazeQueryStore({ prefix: 'todos:open:', limit: 20 });
</script>

{$me?.name}
{#each $open.items as todo}<Todo {todo} />{/each}
{#if $open.nextCursor}<button on:click={$open.loadMore}>More</button>{/if}
<slot />
```

The runes path (Svelte ≥ 5.7) is the same subscription behind `$state.raw` — see
[Which path?](#which-path-store-or-runes) below.

## Exports

| Export                                    | What it gives you                                                 |
| ----------------------------------------- | ----------------------------------------------------------------- |
| `setBlazeContext(cache, options?)`        | the root-component hand-off; returns `{ cache, onError }`         |
| `getBlazeContext()`                       | the installed context (throws a named error when nothing was set) |
| `blazeStore<V>(key, options?)`            | the live value at `key`, as a `readable`                          |
| `blazeQueryStore<V>(filter, options?)`    | a live page: `items` / `nextCursor` / `loadMore()` / `refresh()`  |
| `BLAZE_CONTEXT_KEY`                       | the context key, for advanced wiring                              |
| `blazeValue<V>(key, options?)` (`/runes`) | the live value at `key` as a `$state.raw` cell — Svelte ≥ 5.7     |

### `blazeStore` — by reference, never cloned

A `readable` over `subscribeValue`: the value it hands back is the cache's **live
reference** — never cloned, never proxied — so identity is preserved end to end and an
unrelated write leaves it alone. It reads through the restored snapshot overlay, so a
server-rendered record staged by `restoreSnapshot()` is visible on the very first client
pass: no hydration mismatch, no post-hydration flicker.

On a **tiered** cache this reads memory only: a value that lives solely on disk reads as
`undefined`.

The trade-off is Svelte's own: a `readable` notifies on `set`, so **mutating the cached
object in place does not wake anything** — replace the value or write through the cache.
That is deliberate — a deep proxy on the read path would hand every template a copy of
what the cache holds.

Svelte's auto-subscription (`$store`) subscribes during the first render and unsubscribes
on destroy, so **unmounting the component is the unsubscription**: nothing to remember,
no leaked listeners, and the shared wildcard listener is removed when the last component
goes.

### `blazeQueryStore` — a page that stays live

Runs a `@blaze-cache/core` query filter and re-runs it whenever a mutation could change
the result, through the shared multiplexer (not a component-local listener). Cursors page
— `loadMore()` shows the _next_ page, it does not accumulate — and `refresh()` restarts
from page one, even past a cursor your filter itself carried.

Reactive queries **require `createCache({ indexes: true })`**: with indexes off the store
throws core's setup error during initialisation, naming the option, instead of rendering
an empty page that looks like "no results". The filter is fixed at creation; for a filter
driven by reactive state, re-create the store when it moves (a `{#key}` block remounts
cleanly).

**Tiered mode** passes `queryAsync()` instead of the sync `query()`: the store opens on
`'pending'`, keeps the current page visible while the next one loads, and a setup failure
surfaces as the view's `'error'` state (there is no synchronous read to throw from).

```svelte
<script>
  const page = blazeQueryStore({ prefix: 'disk:', limit: 20 }, { tiered: true });
</script>

{#if $page.status === 'pending'}Loading…{:else}{$page.items.length} rows{/if}
```

## Which path? Store or runes?

Both paths are the same subscription machinery with different wrappers — pick by your
Svelte version and style, not by features:

|                               | Store path (main entry)               | Runes path (`/runes`)                               |
| ----------------------------- | ------------------------------------- | --------------------------------------------------- |
| Svelte                        | **4 and 5**                           | ≥ 5.7 (`createSubscriber` from `svelte/reactivity`) |
| Shape                         | `readable` + `$store`                 | `$state.raw` cell, read as `handle.current`         |
| Teardown                      | auto-subscription, unmount removes it | `createSubscriber` refcount, last reader removes it |
| Identity (no clone, no proxy) | ✅                                    | ✅ — enforced by `$state.raw`                       |

```svelte
<script lang="ts">
  import { setBlazeContext } from '@blaze-cache/svelte';
  import { blazeValue } from '@blaze-cache/svelte/runes';

  let { cache, id } = $props();

  setBlazeContext(cache);
  const user = blazeValue<User>(`user:${id}`);
</script>

{user.current?.name}
```

### Why `$state.raw` (and never plain `$state`)

Rune state is **deep-reactive by default**: `let x = $state(cachedObject)` stores a
_deep proxy_, so every template that reads `x` gets a **copy** — `x === cache.peek(key)`
goes false, and anything comparing cached objects breaks. `$state.raw` stores the value
as-is; the compiled difference is exact (`$state.raw(x)` → `$.state(x)`, plain
`$state(x)` → `$.state($.proxy(x))`).

This package therefore uses `$state.raw` on every read path, and the guarantee is
enforced, not promised: **the conformance suite runs in runes mode with an identity
assertion** (`Object.is(read(), seed)`), so a future refactor to plain `$state` fails CI.

Reading `handle.current` from a template, a `$derived` or an `$effect` both registers the
reader (refcounted, torn down with the last one) and returns the current value; read
outside any effect it returns the last delivered value without subscribing — an
imperative `handle.current` in an event handler sees the same reference the template does.

## SSR boundaries

The bindings are built for the SvelteKit split:

- **Import-safe on the server.** No wasm, no IndexedDB, no DOM at module scope — and
  `svelte/reactivity` resolves its server variant without the `browser` condition, so
  `/runes` loads during SSR too. Nothing here creates a cache, so a server render never
  reaches wasm at all.
- **Create the cache in the browser only.** `hooks.client.ts` runs `createCache(...)`
  when `browser` is true; the server keeps no cache. `setBlazeContext` then receives a
  ready-made cache — there is no async creation path inside a component, because a
  component cannot await one during initialisation.
- **Hydrate from `load`.** Have the server's `load` return a snapshot, restore it beside
  the client cache, and `blazeStore`/`blazeValue` will read through it on the first
  client pass — the value the server rendered, by the same reference rules.

`@blaze-cache/sveltekit` wires exactly this: browser-only init in `hooks.client.ts`, the
context in the root `+layout.svelte`, and the `load` snapshot through a shared safe
bridge.

## Failure modes

`getBlazeContext()` throws an actionable error when no ancestor called
`setBlazeContext(...)` — it names the fix at initialisation rather than failing later at
first read. Deliveries that throw are reported to the store's own `onError`, then the
context's, then `console.error` — a failing subscription never takes its peers down.

## Testing

```sh
pnpm --filter @blaze-cache/svelte test
```

The suite mounts real Svelte components (version-adaptively: `mount()` on 5,
`new Component()` on 4) in `happy-dom` under `node:test`: the shared conformance suite
**twice** — once through the store path, once through runes — exact teardown on unmount
(zero listeners after the last one), the `$state.raw` identity contract with a
plain-`$state` hazard control beside it, cursor paging and the tiered `queryAsync()`
path, plus `expect-type` cases for the generics under both `moduleResolution: bundler`
and `node16`. The Svelte 4 CI leg re-pins `svelte@^4.2.0` in this workspace and runs the
same suite with the runes cases skipped.

## Documentation

Setup and the full integration reference live in the
[repository README](https://github.com/blaze-cache/blaze-cache#readme).

## Part of Blaze Cache

- [`@blaze-cache/core`](https://www.npmjs.com/package/@blaze-cache/core) — the cache itself
- [`@blaze-cache/integration-core`](https://www.npmjs.com/package/@blaze-cache/integration-core) — the runtime this package is built on
- [`@blaze-cache/sveltekit`](https://www.npmjs.com/package/@blaze-cache/sveltekit) — SvelteKit SSR wiring
- [`@blaze-cache/vue`](https://www.npmjs.com/package/@blaze-cache/vue) — Vue bindings
- [`@blaze-cache/react`](https://www.npmjs.com/package/@blaze-cache/react) — React bindings
- [`@blaze-cache/pinia`](https://www.npmjs.com/package/@blaze-cache/pinia) — Pinia store persistence
- [`@blaze-cache/axios`](https://www.npmjs.com/package/@blaze-cache/axios) — HTTP adapter
- [`@blaze-cache/fetch`](https://www.npmjs.com/package/@blaze-cache/fetch) — drop-in `fetch()` replacement

## License

[MIT](https://github.com/blaze-cache/blaze-cache/blob/main/LICENSE) © Blaze Cache
