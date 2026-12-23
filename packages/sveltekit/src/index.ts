/**
 * `@blaze-cache/sveltekit` — SvelteKit SSR wiring for Blaze Cache.
 *
 * Three pieces, each doing one job:
 *
 * | Export | What it gives you |
 * | --- | --- |
 * | {@link createBlazeKitCache} | browser-only cache creation for `hooks.client.ts` (dynamic core import, `undefined` on the server) |
 * | {@link setBlazeKitContext} | the root `+layout.svelte` hand-off: real cache + snapshot restore in the browser, a per-request server cache during SSR |
 * | {@link BlazeKitServerCache} | the per-request `BlazeCache`-shaped facade over a snapshot — exported for tests and advanced wiring |
 *
 * The snapshot itself travels through SvelteKit's own data mechanism: the server's
 * `load` builds it with `makeSnapshotFromRecords` from
 * `@blaze-cache/integration-core/snapshot` (server-safe: its only core import is
 * `@blaze-cache/core/shared`), the client's `data` carries it to the layout. That is the
 * shared safe bridge — this package never serialises, transports or redacts anything
 * itself.
 *
 * This entry is **ESM-only**, `sideEffects: false`, and static-import-free of core's
 * wasm root: importing it during SSR loads no wasm and touches no IndexedDB.
 *
 * @packageDocumentation
 */

export { createBlazeKitCache } from './cache.js';
export type { BlazeKitCacheOptions } from './cache.js';

export { setBlazeKitContext } from './context.js';
export type { BlazeKitContext, BlazeKitContextOptions } from './context.js';

export { BlazeKitServerCache } from './server.js';
