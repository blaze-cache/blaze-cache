<p align="center">
  <img src="https://raw.githubusercontent.com/blaze-cache/blaze-cache/main/docs/assets/blaze-cache-logo.png" alt="Blaze Cache logo" width="150">
</p>

<h1 align="center">@blaze-cache/pinia</h1>

Pinia persistence for Blaze Cache — a store plugin that writes selected stores through the
shared subscription multiplexer from `@blaze-cache/integration-core`. Any number of
components, plugins and other frameworks on the same page still hold exactly one wildcard
listener per cache, and the last store to be disposed removes it.

## What this is (and is not)

A store opts in with a `blaze` option; from then on the binding runs **both directions
over one key**:

| Direction     | Trigger                                               | What happens                                                         |
| ------------- | ----------------------------------------------------- | -------------------------------------------------------------------- |
| store → cache | any change to the picked state                        | the record is rewritten (`$subscribe`, `detached: true`, sync flush) |
| cache → store | another tab, an explicit `cache.set`, an invalidation | the store is patched back — but never over an edit in progress       |

This is persistence, not a state manager: your store stays the source of truth while it is
open, Pinia DevTools still sees every mutation, and a store that never declares `blaze` is
untouched — no listener, no key, no write.

Like every binding in the 0.6.0 line, this wraps **the cache itself**, not a query
library. If you already run TanStack Query or SWR, their adapters —
[`@blaze-cache/react-query`](https://www.npmjs.com/package/@blaze-cache/react-query) and
[`@blaze-cache/swr`](https://www.npmjs.com/package/@blaze-cache/swr) — mirror _those
libraries'_ query caches through Blaze and are the better fit; this package is for the
store-shaped part of the app.

## Install

```sh
npm install @blaze-cache/pinia   # pinia ^2 || ^3, vue ^3.5 and @blaze-cache/vue are peer dependencies
```

`@beta` is npm's dist-tag for prereleases; append it to install a prerelease instead of
this stable release.

- **ESM only**, `sideEffects: false`.
- No wasm, no IndexedDB, no DOM at module scope — importing this package is SSR-safe, and
  it never reaches `@blaze-cache/core` at all: it binds the cache `createBlazePlugin`
  installed, it does not create one.
- Cleanup is tied to the store's own effect scope, so `$dispose` is the unsubscription —
  there is nothing to unsubscribe by hand.

## Quick start

```ts
// main.ts
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { createBlazePlugin } from '@blaze-cache/vue';
import { blazePiniaPlugin } from '@blaze-cache/pinia';
import { cache } from './blaze.js'; // a cache created by @blaze-cache/core
import App from './App.vue';

const app = createApp(App);
app.use(createBlazePlugin(cache)); // the pinia plugin reads the cache from here
app.use(createPinia().use(blazePiniaPlugin));
app.mount('#app');
```

```ts
// stores/counter.ts
import { defineStore } from 'pinia';
import { ref } from 'vue';

export const useCounter = defineStore(
  'counter',
  () => {
    const count = ref(0);
    return { count };
  },
  { blaze: { ttlMs: 60_000, tags: ['session'] } },
);
```

That is the whole integration: `useCounter()` behaves exactly as before, and every change
is persisted under `pinia:counter$state` for a minute, tagged for scoped purging.

## The `blaze` option

| Option  | Type                | Default                                    | What it does                                                                         |
| ------- | ------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------ |
| `key`   | `string`            | `'state'`                                  | record id inside the store's key — the cache key is `pinia:<store>$<key>`            |
| `ttlMs` | `number`            | never expires                              | milliseconds until the record expires (core's rule: `0`/negative/`NaN` never expire) |
| `tags`  | `readonly string[]` | none                                       | extra tags beneath `framework` → `pinia` → `pinia:<store>`                           |
| `pick`  | `readonly string[]` | every field `$state` has at store creation | state fields to persist — a record is rewritten from these alone                     |

`blaze: {}` is a complete configuration: bind with the defaults. A field **added** to the
store after creation is not tracked (the field list is computed once) — declare it in
`state()`/the setup up front, or name it in `pick`.

## The restore contract

Hydration runs **before either direction is wired up**, so it cannot write the cache and
cannot reach another tab — no re-persisting what you just read, no broadcast loop, and no
flash between "restored" and "live" on the first client pass. Three rules keep the two
directions from fighting afterwards:

1. **Insert-if-absent.** A field the record omits keeps whatever `state()` gave it; the
   restore only fills what the record actually carries.
2. **A local edit wins.** The baseline captured right after the restore records what the
   cache last delivered, field by field. A stale or out-of-order record may only fill fields
   the store still agrees on — it cannot clobber an edit in progress.
3. **Absence always clears.** An invalidation removes the record, the picked fields empty,
   and the baseline re-opens the store to whatever record arrives next.

The one consequence to know: while a local edit stands, that field stops accepting cache
records until an invalidation clears it — the same "the open store is authoritative"
rule the restore starts from.

Keys are built with `resolveKey`, so a `$` in an id is the only documented collision
(`cart` + `draft` and `cart$draft` + `state` share a key); ids with `$` are the caller's
to avoid.

## Teardown and purging

```ts
store.$dispose(); // stops both directions — the binding is gone with the store
```

Component unmounts do **not** tear the binding down: stores outlive components, and the
binding outlives both, tied to the store's own scope.

```ts
import { purgeBlazePinia } from '@blaze-cache/pinia';

purgeBlazePinia(cache, 'cart'); // only `pinia:cart` and its records
purgeBlazePinia(cache); // every record this plugin wrote
```

The purge helpers follow the tag hierarchy segment by segment: purging `cart` never
reaches `cart2`, and never reaches another binding's records.

## Failure modes

A store whose `blaze` option is present but whose app never ran `createBlazePlugin` throws
a named error at store creation (it names the plugin). A failing `cache.set` is reported to
the plugin's `onError` as `'imperative'` instead of throwing out of your mutation, and a
delivery that throws is reported as `'listener'`/`'view'` — a failure on one store never
takes its peers down.

## Testing

```sh
pnpm --filter @blaze-cache/pinia test
```

The suite runs against the real wasm cache under `node:test` in `happy-dom`: the shared
conformance suite (ten cases, no skips, twice on one cache), write-through and its
redundant-write skip, the restore contract including the invalidate-then-repopulate loop,
the baseline's edit-wins guard, exact teardown on `$dispose`, scoped purging, and
`expect-type` cases for the option bags under both `moduleResolution: bundler` and
`node16`.

## Documentation

Setup and the full integration reference live in the
[repository README](https://github.com/blaze-cache/blaze-cache#readme).

## Part of Blaze Cache

- [`@blaze-cache/core`](https://www.npmjs.com/package/@blaze-cache/core) — the cache itself
- [`@blaze-cache/integration-core`](https://www.npmjs.com/package/@blaze-cache/integration-core) — the runtime this package is built on
- [`@blaze-cache/vue`](https://www.npmjs.com/package/@blaze-cache/vue) — Vue plugin and composables (this package reads the cache through it)
- [`@blaze-cache/react`](https://www.npmjs.com/package/@blaze-cache/react) — React bindings
- [`@blaze-cache/react-query`](https://www.npmjs.com/package/@blaze-cache/react-query) — TanStack Query persistence
- [`@blaze-cache/axios`](https://www.npmjs.com/package/@blaze-cache/axios) — HTTP adapter
- [`@blaze-cache/fetch`](https://www.npmjs.com/package/@blaze-cache/fetch) — drop-in `fetch()` replacement

## License

[MIT](https://github.com/blaze-cache/blaze-cache/blob/main/LICENSE) © Blaze Cache
