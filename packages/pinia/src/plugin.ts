/**
 * `blazePiniaPlugin` — the Pinia plugin that persists selected stores through the shared
 * subscription multiplexer, and the restore contract that keeps hydration from looping.
 *
 * A store opts in with a `blaze` option; everything else is left alone:
 *
 * ```ts
 * export const useCart = defineStore('cart', setup, { blaze: { ttlMs: 60_000 } });
 * ```
 *
 * From then on the binding runs **both directions over one key** (`pinia:<store>$<record>`)
 * under three rules that keep them from fighting:
 *
 * 1. **The restore runs before either subscription exists.** Hydration can therefore
 *    neither write the cache nor notify another tab — that is the loop the restore
 *    contract exists to prevent — and the writer is installed only once it has finished.
 * 2. **A local edit wins.** The baseline captured right after the restore records what the
 *    cache last delivered field by field; a later record may only fill fields the store
 *    still agrees on, so a stale or out-of-order record cannot clobber an edit in progress.
 * 3. **Absence always clears.** An invalidation removes the record, the store empties, and
 *    the baseline re-opens it to whatever record arrives next.
 *
 * @packageDocumentation
 */

import { getCurrentScope, onScopeDispose, toRaw } from 'vue';
import type { App } from 'vue';
import type { PiniaPlugin, StateTree } from 'pinia';
import { resolveKey, subscribeValue } from '@blaze-cache/integration-core';
import { readThrough } from '@blaze-cache/integration-core/snapshot';
import { useBlazeContext, type BlazeContext, type BlazeErrorHandler } from '@blaze-cache/vue';

/**
 * What one store asks of the binding — the `blaze` key of a `defineStore` options object,
 * augmented into Pinia's own option types so `defineStore(..., { blaze })` type-checks.
 */
export interface BlazeStoreOptions {
  /**
   * Record id inside the store's key: the cache key is `pinia:<store>$<key>`, and `'state'`
   * is the default. Two stores may share a store id only when their `key`s differ — the
   * `$` is a plain separator and is not escaped.
   */
  key?: string;
  /**
   * Milliseconds until the record expires. Core's rule: omitted, `0`, negatives and `NaN`
   * all mean *never expires*, so leaving this out persists indefinitely.
   */
  ttlMs?: number;
  /** Extra tags on every write, beneath `framework` → `pinia` → `pinia:<store>`. */
  tags?: readonly string[];
  /**
   * State fields to persist. Defaults to every own field `$state` has when the store is
   * created — which is why a field added to the store later is not tracked.
   *
   * A record is rewritten from these fields alone, so narrowing `pick` narrows what the
   * record holds too.
   */
  pick?: readonly string[];
}

declare module 'pinia' {
  export interface DefineStoreOptionsBase<S extends StateTree, Store> {
    /** Blaze Cache persistence for this store — see {@link BlazeStoreOptions}. */
    blaze?: BlazeStoreOptions;
  }
}

/** A record is anything that could carry fields; a primitive or `null` never can. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/**
 * The cache the app installed with `createBlazePlugin`, read through the injection graph.
 *
 * Pinia applies plugins with the app it was installed into, which is exactly the app the
 * Vue plugin provided the cache to; a pinia used with no app at all falls through to
 * `useBlazeContext()`'s own error, which names the missing plugin instead of failing here
 * with no context.
 */
function resolveBlaze(app: App | null): BlazeContext<any> {
  const read = (): BlazeContext<any> => useBlazeContext();
  return app !== null && typeof app.runWithContext === 'function'
    ? app.runWithContext(read)
    : read();
}

/**
 * Persists every store that declares `blaze`, both directions, tied to the store's own
 * effect scope so `$dispose` is the unsubscription.
 *
 * @example
 * ```ts
 * pinia.use(blazePiniaPlugin);
 * ```
 */
export const blazePiniaPlugin: PiniaPlugin = (context) => {
  const { store, options } = context;
  const blaze = options.blaze;
  // Not every store opts in: for the rest this plugin is a no-op.
  if (blaze === undefined) return;

  const fields: readonly string[] = blaze.pick ?? Object.keys(store.$state);
  // `pick: []` has nothing to persist and nothing to restore — don't wire a listener up.
  if (fields.length === 0) return;

  const { cache, onError } = resolveBlaze(context.app as App | null);

  const storeTag = resolveKey(['pinia', store.$id]);
  const key = `${storeTag}$${resolveKey([blaze.key ?? 'state'])}`;
  const tags = [...new Set(['framework', 'pinia', storeTag, ...(blaze.tags ?? [])])];

  const readField = (field: string): unknown => store.$state[field];

  // ---- the restore --------------------------------------------------------
  // Nothing is subscribed yet, so this patch cannot write the cache and cannot reach
  // another tab: the non-persisting, non-broadcasting half of the restore contract.
  // It also only inserts what the record actually carries — a field the record omits
  // keeps whatever `state()` gave it.
  const restored = readThrough(cache, key);
  if (isRecord(restored)) {
    const fills: StateTree = {};
    for (const field of fields) {
      const value = restored[field];
      if (value !== undefined) fills[field] = value;
    }
    if (Object.keys(fills).length > 0) {
      store.$patch((pending) => {
        for (const field of Object.keys(fills)) pending[field] = fills[field];
      });
    }
  }

  // What the cache last put here, read back through the store so both sides of every
  // comparison are the same representation (a plain `ref` hands back a reactive proxy).
  const baseline: StateTree = {};
  for (const field of fields) baseline[field] = readField(field);

  let syncing = false;
  let stopped = false;

  /** Applies a cache-side change as one grouped patch, with the writer held down. */
  const applyFromCache = (mutate: (pending: StateTree) => void): void => {
    syncing = true;
    try {
      store.$patch(mutate);
    } finally {
      syncing = false;
    }
  };

  // ---- cache → store ------------------------------------------------------
  const stopReading = subscribeValue(
    cache,
    key,
    (next) => {
      if (stopped) return;

      if (next === undefined) {
        // The record is gone. Absence outranks a local edit: the data was invalidated,
        // and clearing is what re-opens the store to the record that replaces it.
        const cleared = fields.filter((field) => readField(field) !== undefined);
        for (const field of fields) baseline[field] = undefined;
        if (cleared.length > 0) {
          applyFromCache((pending) => {
            for (const field of cleared) pending[field] = undefined;
          });
        }
        return;
      }

      if (!isRecord(next)) return; // a foreign shape at our key carries none of our fields

      const fills: string[] = [];
      for (const field of fields) {
        if (next[field] === undefined) continue; // the record doesn't speak for this field
        if (!Object.is(readField(field), baseline[field])) continue; // rule 2: edit wins
        fills.push(field);
      }
      if (fills.length === 0) return;

      applyFromCache((pending) => {
        for (const field of fills) pending[field] = next[field];
      });
      for (const field of fills) baseline[field] = readField(field);
    },
    { onError: (error, source) => onError(error, source) },
  );

  // ---- store → cache ------------------------------------------------------
  const pickedState = (): StateTree => {
    const picked: StateTree = {};
    for (const field of fields) picked[field] = toRaw(readField(field));
    return picked;
  };

  const sameAsRecord = (picked: StateTree, record: unknown): boolean => {
    if (!isRecord(record)) return false;
    for (const field of fields) {
      if (!Object.is(picked[field], record[field])) return false;
    }
    return true;
  };

  const stopWriting = store.$subscribe(
    () => {
      if (stopped || syncing) return;
      const picked = pickedState();
      const record = cache.peek(key);
      if (sameAsRecord(picked, record)) return;
      // Nothing to store and nothing stored: don't manufacture an empty record.
      if (!isRecord(record) && fields.every((field) => picked[field] === undefined)) return;
      try {
        cache.set(key, picked, { ttlMs: blaze.ttlMs, tags });
      } catch (error) {
        onError(error, 'imperative');
      }
    },
    { detached: true, flush: 'sync' },
  );

  // ---- teardown -----------------------------------------------------------
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    stopReading();
    stopWriting();
  };

  // The plugin runs inside the store's effect scope, so `$dispose` disposes the binding;
  // the wrapper covers a store torn down without that scope ever running its callbacks.
  if (getCurrentScope() !== undefined) onScopeDispose(stop);
  const dispose = store.$dispose;
  store.$dispose = () => {
    stop();
    dispose.call(store);
  };
};
