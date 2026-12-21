<p align="center">
  <img src="https://raw.githubusercontent.com/blaze-cache/blaze-cache/main/docs/assets/blaze-cache-logo.png" alt="Blaze Cache logo" width="150">
</p>

<h1 align="center">@blaze-cache/vue</h1>

Vue bindings for Blaze Cache — a plugin that injects the cache, and `shallowRef`
composables over the shared subscription multiplexer from `@blaze-cache/integration-core`.
Any number of components, plugins and other frameworks on the same page still hold exactly
one wildcard listener per cache, and the last effect scope to dispose removes it.

## What this is (and is not)

This package is the cache itself, exposed through Vue's reactivity — there is no
third-party query layer in between:

| Package                                                                              | Wraps               | You reach for it when                                                      |
| ------------------------------------------------------------------------------------ | ------------------- | -------------------------------------------------------------------------- |
| [`@blaze-cache/react-query`](https://www.npmjs.com/package/@blaze-cache/react-query) | TanStack Query v5   | you already use `useQuery` and want it persisted (React)                   |
| [`@blaze-cache/swr`](https://www.npmjs.com/package/@blaze-cache/swr)                 | SWR                 | you already use `useSWR` and want it persisted (React)                     |
| **`@blaze-cache/vue`**                                                               | nothing — the cache | you want the cache to _be_ your data layer: subscribe by key, page a query |

`cache.set` is the write, `useBlazeValue` is the read, and a mutation is what you make of
it. If you already run TanStack Query on Vue, keep it — this package is for apps that read
and write the cache directly.

## Install

```sh
npm install @blaze-cache/vue   # vue ^3.5 and @blaze-cache/integration-core are peer dependencies
```

`@beta` is npm's dist-tag for prereleases; append it to install a prerelease instead of
this stable release.

- **ESM only**, `sideEffects: false`.
- No wasm, no IndexedDB, no DOM at module scope: importing this package is SSR-safe, and
  even a plugin asked to `createCache` imports core's wasm-backed root only inside the
  dynamic import that builds it.
- Every subscription is tied to the component's **effect scope**, so unmounting is the
  cleanup — there is nothing to unsubscribe by hand.

## Quick start

```ts
// main.ts
import { createApp } from 'vue';
import { createBlazePlugin } from '@blaze-cache/vue';
import { cache } from './blaze.js'; // a cache created by @blaze-cache/core
import App from './App.vue';

createApp(App).use(createBlazePlugin(cache)).mount('#app');
```

Passing creation options instead of a cache starts an async build — await `ready` before
mounting (the equivalent of React's provider `fallback`):

```ts
const plugin = createBlazePlugin({ wasm, persistence: false });
await plugin.ready; // or pass a factory: createBlazePlugin(() => createCache({...}))
createApp(App).use(plugin).mount('#app');
```

```vue
<!-- App.vue -->
<script setup lang="ts">
import { shallowRef } from 'vue';
import { useBlazeQuery, useBlazeValue, trigger } from '@blaze-cache/vue';

const filter = shallowRef('open');
const user = useBlazeValue<User>('user:me');
const todos = useBlazeQuery<Todo>(() => ({ prefix: `todos:${filter.value}:`, limit: 20 }));

function rename(name: string) {
  if (!user.value) return;
  // The ref holds the cache's live reference: in-place mutation is silent by design,
  // because a shallowRef notifies on reference change only.
  user.value.name = name;
  trigger(user); // the explicit escape hatch — one notification, same reference
}
</script>
```

## Composables

| Export                                | What it gives you                                                         |
| ------------------------------------- | ------------------------------------------------------------------------- |
| `createBlazePlugin(source, options?)` | `app.use(...)` plus `ready` — a cache, `createCache` options or a factory |
| `useBlaze()`                          | the injected cache (throws a named error if the plugin is missing)        |
| `useBlazeValue<V>(key, options?)`     | the live value at `key`, as a `shallowRef`                                |
| `useBlazeQuery<V>(filter, options?)`  | a live page: `items` / `nextCursor` / `loadMore()` / `refresh()`          |
| `useBlazeTag(tag, options?)`          | the tag's keys, membership-stable                                         |
| `trigger(ref)`                        | notify watchers after you mutate a cached object in place                 |
| `useBlazeContext()`                   | `{ cache, onError }` for building your own composables                    |

### `useBlazeValue` — by reference, never cloned

The ref holds the cache's **live reference** — never cloned, never deep-proxied — so
identity is preserved end to end and an unrelated write leaves it alone. It reads through
the restored snapshot overlay, so a server-rendered record staged by `restoreSnapshot()` is
visible on the very first client pass: no hydration mismatch, no post-hydration flicker.

On a **tiered** cache this reads memory only: a value that lives solely on disk reads as
`undefined`.

The trade-off is Vue's own: a `shallowRef` notifies on reference change only, so
**mutating the cached object in place does not trigger an update**. Replace `ref.value`
with a new object, or call `trigger(ref)` to force exactly one. That is deliberate — a deep
proxy on the read path would clone-by-proxy everything the cache hands out.

`throttleMs: 0` (the default) coalesces a synchronous burst into one update; a positive
value batches into one trailing timer.

### `useBlazeQuery` — a page that stays live

Runs a `@blaze-cache/core` query filter and re-runs it whenever a mutation could change
the result, through the shared multiplexer (not a component-local listener). Cursors page —
`loadMore()` shows the _next_ page, it does not accumulate — and `refresh()` restarts from
page one, even past a cursor your filter itself carried.

Reactive queries **require `createCache({ indexes: true })`**: with indexes off the
composable throws core's setup error during setup, naming the option. Pass a **getter**
(`() => ({ prefix: q.value, limit: 20 })`) when the filter depends on reactive state — the
filter's _content_ is the subscription identity, so a fresh but equivalent object never
resubscribes, and the new filter is read synchronously.

### `useBlazeTag` — membership-stable

`watch(keys, recompute)` re-runs exactly when the tag's membership changes: writes to an
unchanged key set do not fire, because the multiplexer hands out a frozen, membership-stable
array. For a single value's reactivity use `useBlazeValue`.

### Scope lifecycle

Every composable subscribes inside the caller's effect scope and registers its teardown
with `onScopeDispose`, so **unmounting the component is the unsubscription** — no `onUnmounted`
hooks, no leaked listeners, and the shared wildcard listener is removed when the last scope
disposes. Using a composable outside any effect scope warns instead of leaking; call it from
`setup()` (or an effect you own) and cleanup is exact.

### Failure modes

`useBlaze()` throws an actionable error in three named situations: no `createBlazePlugin`
above (it names the plugin), creation still in flight (it names `ready`), and creation
failed (the **original** error, not a stand-in). Deliveries that throw are reported to the
composable's own `onError`, then the plugin's, then `console.error` — a failing subscription
never takes its peers down.

## Testing

```sh
pnpm --filter @blaze-cache/vue test
```

The suite mounts real Vue apps in `happy-dom` under `node:test`: the shared conformance
suite (ten cases, no skips), exact teardown on scope disposal (zero listeners after
unmount), the in-place-mutation/`trigger()` contract, cursor paging, the three `useBlaze()`
failure modes, and `expect-type` cases for the generics under both `moduleResolution:
bundler` and `node16`.

## Documentation

Setup and the full integration reference live in the
[repository README](https://github.com/blaze-cache/blaze-cache#readme).

## Part of Blaze Cache

- [`@blaze-cache/core`](https://www.npmjs.com/package/@blaze-cache/core) — the cache itself
- [`@blaze-cache/integration-core`](https://www.npmjs.com/package/@blaze-cache/integration-core) — the runtime this package is built on
- [`@blaze-cache/pinia`](https://www.npmjs.com/package/@blaze-cache/pinia) — Pinia store persistence
- [`@blaze-cache/react`](https://www.npmjs.com/package/@blaze-cache/react) — React bindings
- [`@blaze-cache/react-query`](https://www.npmjs.com/package/@blaze-cache/react-query) — TanStack Query persistence
- [`@blaze-cache/axios`](https://www.npmjs.com/package/@blaze-cache/axios) — HTTP adapter
- [`@blaze-cache/fetch`](https://www.npmjs.com/package/@blaze-cache/fetch) — drop-in `fetch()` replacement

## License

[MIT](https://github.com/blaze-cache/blaze-cache/blob/main/LICENSE) © Blaze Cache
