/**
 * The store path: `blazeStore(key)` — a `readable` over the shared subscription
 * multiplexer, for Svelte 4 and 5 alike.
 *
 * @packageDocumentation
 */

import { readable, type Readable } from 'svelte/store';
import { subscribeValue, type ViewErrorSource } from '@blaze-cache/integration-core';
import { readThrough } from '@blaze-cache/integration-core/snapshot';

import { getBlazeContext } from './context.js';

/** Options for {@link blazeStore}. */
export interface BlazeStoreOptions {
  /**
   * Coalescing window for change notifications — `0` (default) batches a synchronous
   * burst into one update, a positive value into one trailing timer.
   */
  throttleMs?: number;
  /**
   * Reported when this subscription's delivery throws; falls back to the context's
   * `onError`, then to `console.error` — a failing store never takes its peers down.
   */
  onError?: (error: unknown) => void;
}

/**
 * A `readable` store holding the cache's **live reference** at `key`.
 *
 * Built on `subscribeValue` from the shared multiplexer: a page with fifty of these holds
 * exactly one wildcard listener on the cache, and the last component to unmount removes
 * it. The value is never cloned and never proxied — `$store` hands back the same object
 * the cache holds, so identity is preserved end to end. The trade-off is Svelte's: a
 * `readable` notifies on `set`, so **mutating the cached object in place does not wake
 * anything** — replace the value (or write through the cache) instead.
 *
 * The subscription lives exactly as long as the store has subscribers: Svelte's
 * auto-subscription (`$store`) subscribes during the first render and unsubscribes on
 * destroy, so unmounting the component removes the listener with no cleanup to remember
 * — the zero-listeners contract, for free. On a **tiered** cache this reads memory only:
 * a value that lives solely on disk reads as `undefined`.
 *
 * @example
 * ```svelte
 * <script>
 *   import { blazeStore } from '@blaze-cache/svelte';
 *   export let id;
 *   const user = blazeStore<User>(`user:${id}`);
 * </script>
 *
 * {$user?.name}
 * ```
 */
export function blazeStore<V = any>(
  key: string,
  options?: BlazeStoreOptions,
): Readable<V | undefined> {
  const { cache, onError } = getBlazeContext<V>();

  // The explicit type argument matters: `readable`'s optional `value?: T` parameter
  // strips `undefined` while inferring, which would fix `T` to `V` and reject the
  // `undefined` this store legitimately holds (an absent key).
  return readable<V | undefined>(readThrough<V>(cache, key), (set) => {
    // The value above was frozen when `blazeStore()` ran (component initialisation);
    // re-read now that the first subscriber actually exists. A write between those two
    // moments — the rest of the script, a deferred `{#if}` — would otherwise stay
    // invisible until the *next* change.
    set(readThrough<V>(cache, key));

    const stop = subscribeValue<V>(cache, key, (value) => set(value), {
      throttleMs: options?.throttleMs,
      onError: (error: unknown, source: ViewErrorSource) => {
        if (options?.onError !== undefined) options.onError(error);
        else onError(error, source);
      },
    });
    return () => stop();
  });
}
