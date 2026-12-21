/**
 * `purgeBlazePinia()` — drop what this binding wrote, for one store or for all of them.
 *
 * A thin, named wrapper over the shared scoped-purge helpers, so pinia's tag hierarchy
 * (`framework` → `pinia` → `pinia:<store>`) is swept by the same segment-based rules every
 * other binding uses: purging one store never reaches sideways into another, and a
 * look-alike id that merely starts the same way is left alone.
 *
 * @packageDocumentation
 */

import { purgeFramework, purgeKind, resolveKey } from '@blaze-cache/integration-core';

/**
 * Removes the records of every store this plugin persisted — or of exactly one.
 *
 * The cache parameter is typed through `purgeKind` itself rather than through
 * `@blaze-cache/core`, which this package does not depend on: any `BlazeCache` the shared
 * helpers accept is accepted here.
 *
 * @param cache - the cache the stores were persisted into.
 * @param storeId - a store's `$id` (`'cart'`); omit it to purge **all** pinia records.
 * @returns the keys that were actually removed — an empty array means nothing matched,
 *   the same contract as `cache.invalidateTags()`.
 *
 * @example
 * ```ts
 * purgeBlazePinia(cache);            // every record under `pinia`
 * purgeBlazePinia(cache, 'cart');    // only `pinia:cart` and its records
 * ```
 */
export function purgeBlazePinia(
  cache: Parameters<typeof purgeKind>[0],
  storeId?: string,
): string[] {
  return storeId === undefined
    ? purgeFramework(cache, 'pinia')
    : purgeKind(cache, resolveKey(['pinia', storeId]));
}
