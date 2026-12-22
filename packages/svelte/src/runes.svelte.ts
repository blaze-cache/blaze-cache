/**
 * The Svelte 5 runes path — `@blaze-cache/svelte/runes`.
 *
 * A separate entry point on purpose: this module imports `svelte/reactivity`
 * (`createSubscriber`, Svelte >= 5.7) and is compiled from a `.svelte.ts` source that
 * uses runes, so the main entry — which must keep working on Svelte 4 — never loads it.
 *
 * The value lives in **`$state.raw`, never plain `$state`**: rune state is deep-reactive
 * by default, and a deep proxy over the cached object would hand every template a copy
 * instead of the cache's live reference — the identity hazard this package exists to
 * avoid. (Compiled, the difference is exact: `$state.raw(x)` becomes `$.state(x)`,
 * plain `$state(x)` becomes `$.state($.proxy(x))`.)
 *
 * @packageDocumentation
 */

import { createSubscriber } from 'svelte/reactivity';
import { subscribeValue, type ViewErrorSource } from '@blaze-cache/integration-core';
import { readThrough } from '@blaze-cache/integration-core/snapshot';

import { getBlazeContext } from './context.js';

/** Options for {@link blazeValue}. */
export interface BlazeValueOptions {
  /**
   * Coalescing window for change notifications — `0` (default) batches a synchronous
   * burst into one update, a positive value into one trailing timer.
   */
  throttleMs?: number;
  /**
   * Reported when this subscription's delivery throws; falls back to the context's
   * `onError`, then to `console.error`.
   */
  onError?: (error: unknown) => void;
}

/** What {@link blazeValue} returns. */
export interface BlazeValueHandle<V> {
  /**
   * The cache's live reference at `key` — never cloned, never proxied (`$state.raw`
   * underneath), so identity holds end to end.
   *
   * Read it from a template, a `$derived` or an `$effect`: that read both subscribes —
   * refcounted by `createSubscriber`, torn down with the last reader — and returns the
   * current value. Read outside any effect it returns the last delivered value without
   * subscribing (a no-op, not an error), so an imperative `handle.current` in a test or
   * an event handler sees the same reference the template does.
   *
   * The trade-off, same as the store path: a `readable`-style notify happens on
   * **replacement**, so mutating the cached object in place wakes nothing — write
   * through the cache (or replace the value) instead.
   */
  readonly current: V | undefined;
}

/**
 * The live value at `key` as a `$state.raw` cell — the rune-native counterpart of
 * `blazeStore`.
 *
 * Built on `subscribeValue` from the shared multiplexer, bridged into Svelte's reactivity
 * by `createSubscriber`: a page with fifty of these holds exactly one wildcard listener
 * on the cache, and the last reader to go away removes it (the refcount includes the
 * microtask-delayed teardown Svelte uses, so a StrictMode-style double mount cannot
 * drop the subscription out from under its twin).
 *
 * Call it during component initialisation (like any context read). On a **tiered** cache
 * this reads memory only.
 *
 * @example
 * ```svelte
 * <script lang="ts">
 *   import { blazeValue } from '@blaze-cache/svelte/runes';
 *   let { id } = $props();
 *   const user = blazeValue<User>(`user:${id}`);
 * </script>
 *
 * {user.current?.name}
 * ```
 */
export function blazeValue<V = any>(key: string, options?: BlazeValueOptions): BlazeValueHandle<V> {
  const { cache, onError } = getBlazeContext<V>();

  // `$state.raw`, never `$state`: plain rune state would deep-proxy the cached object.
  let current = $state.raw(readThrough<V>(cache, key));

  const subscribe = createSubscriber((update) => {
    const stop = subscribeValue<V>(
      cache,
      key,
      (value) => {
        current = value;
        update();
      },
      {
        throttleMs: options?.throttleMs,
        onError: (error: unknown, source: ViewErrorSource) => {
          if (options?.onError !== undefined) options.onError(error);
          else onError(error, source);
        },
      },
    );
    return () => stop();
  });

  return {
    get current() {
      // Inside an effect (template, `$derived`, `$effect`) this registers the reader and
      // starts the subscription; outside one it is a no-op — `current` below is still the
      // last value the cache delivered.
      subscribe();
      return current;
    },
  };
}
