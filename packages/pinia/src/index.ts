/**
 * Pinia persistence for Blaze Cache — a store plugin that writes selected stores through
 * the shared subscription multiplexer from `@blaze-cache/integration-core`. Any number of
 * components, plugins and other frameworks on the same page still hold exactly one
 * wildcard listener per cache, and the last store to be disposed removes it.
 *
 * A store opts in with a `blaze` option; from then on the binding is **bidirectional**:
 * the store writes through to the cache on every change, and the cache (another tab, an
 * explicit `cache.set`, an invalidation) patches the store back — with a restore that runs
 * before either direction is wired up, so hydration neither re-writes storage nor
 * broadcasts, and a baseline that keeps a stale record from clobbering a local edit.
 *
 * | Export | What it is |
 * | --- | --- |
 * | `blazePiniaPlugin` | `pinia.use(...)` — the binding for stores that declare `blaze` |
 * | `purgeBlazePinia(cache, storeId?)` | drop one store's records, or every pinia record |
 *
 * @packageDocumentation
 */

export { blazePiniaPlugin } from './plugin.js';
export type { BlazeStoreOptions } from './plugin.js';
export { purgeBlazePinia } from './purge.js';
